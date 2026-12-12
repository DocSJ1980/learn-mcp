import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/db";
import { consumeEvents, sweepOutbox } from "../src/event-delivery";
import { EVENTS_EXTENSION, EVENTS_QUEUE, type EventsMessage } from "../src/events";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { userStateFor } from "../src/user-state";
import { checkWebhookUrl, isPublicAddress, postSigned, signWebhook, testResolver, WebhookUrlError } from "../src/webhooks";
import { addMember, callToolAs, removeMember, sendAs, signUp, text } from "./helpers";
import { makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 15: events (EVENTS.md). The order and its events in one transaction
 * (the outbox), publishing through the events queue, poll and webhook
 * delivery, the list_recent_events fallback, and that events never cross
 * companies or reach a removed member.
 *
 * The events queue's send is captured (like the import tests), and the
 * consumer is driven by hand with createMessageBatch, so nothing runs in the
 * background behind a test. Webhook receivers are played by a stub of fetch.
 */

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;
let aCustomer: number;
let aProduct: { product_id: number; list_price: number };

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
  aCustomer = (await sharedOwner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [t.a.orgId])).rows[0].id;
  aProduct = (
    await sharedOwner.query("SELECT product_id, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [t.a.orgId])
  ).rows[0];
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));
afterEach(() => vi.restoreAllMocks());

/** Captures what the tools send to the events queue. */
function captureQueue(): EventsMessage[] {
  const sent: EventsMessage[] = [];
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body) => {
    sent.push(body as EventsMessage);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as unknown as QueueSendResponse;
  });
  return sent;
}

/** Runs the events consumer on messages, as the queue would. */
async function consume(messages: EventsMessage[], attempts = 1) {
  const batch = createMessageBatch<unknown>(
    EVENTS_QUEUE,
    messages.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await consumeEvents(batch, env);
  return getQueueResult(batch, ctx);
}

type Posted = { url: string; headers: Headers; body: string };

/**
 * Plays every webhook receiver: answers the verification challenge, has no
 * well-known file, and records each event delivery. `status` picks the answer
 * to deliveries (204 by default).
 */
function webhookReceivers(status: (url: string) => number = () => 204): Posted[] {
  const posted: Posted[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/.well-known/")) return new Response("not found", { status: 404 });
    const body = String(init?.body ?? "");
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
    posted.push({ url, headers: new Headers(init?.headers), body });
    return new Response(null, { status: status(url) });
  });
  return posted;
}

const SECRET = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

const subscribe = (as: TenantContext, name: string, url: string, args: Record<string, unknown> = {}) =>
  sendAs(as, "events/subscribe", { name, arguments: args, delivery: { mode: "webhook", url, secret: SECRET } }, name);

async function order(as: TenantContext, quantity: number, order_date?: string) {
  // This file makes more orders than the write limit allows a minute; the limit has its own tests.
  await runInDurableObject(userStateFor(env.USER_STATE, as), (_o, ctx) => ctx.storage.delete("writes"));
  const result = await callToolAs(as, "create_order", { customer_id: aCustomer, items: [{ product_id: aProduct.product_id, quantity }], ...(order_date ? { order_date } : {}) });
  expect(result.isError, text(result)).toBeFalsy();
  return result.structuredContent as { order_id: string; total: number };
}

const outbox = async (orgId: string, owner = sharedOwner) =>
  (await owner.query("SELECT event_id, name, data, published_at, user_id FROM event_outbox WHERE org_id = $1 ORDER BY seq", [orgId])).rows;

describe("the Events extension", () => {
  it("is advertised in server/discover and lists two event types, by poll and webhook", async () => {
    const discover = (await sendAs(t.a.asMember, "server/discover", {})).result!;
    expect(discover.capabilities.extensions[EVENTS_EXTENSION]).toEqual({});
    expect(discover.capabilities.events).toEqual({});
    const listed = await sendAs(t.a.asMember, "events/list", {});
    expect(listed.error, JSON.stringify(listed.error)).toBeUndefined();
    const list = listed.result!;
    expect(list.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const type of list.events) {
      expect(type.delivery).toEqual(["poll", "webhook"]);
      expect(type.payloadSchema.type).toBe("object");
      expect(type.inputSchema.type).toBe("object");
    }
  });

  it("answers push (events/stream) with Unsupported", async () => {
    const body = await sendAs(t.a.asMember, "events/stream", { name: "order.created", arguments: {}, cursor: null }, "order.created");
    expect(body.error?.code).toBe(-32026);
  });
});

describe("the transactional outbox", () => {
  it("writes order.created in the order's transaction and queues the company after the commit", async () => {
    const sent = captureQueue();
    const before = (await outbox(t.a.orgId)).length;
    const created = await order(t.a.asAdmin, 1, "2021-01-05");
    const rows = (await outbox(t.a.orgId)).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order.created", published_at: null, user_id: t.a.asAdmin.userId });
    expect(rows[0].event_id).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(rows[0].data).toMatchObject({ order_id: created.order_id, total: created.total, currency: "PKR", customer_id: aCustomer });
    // Small and safe: no email, phone or address.
    expect(Object.keys(rows[0].data).sort()).toEqual(["currency", "customer", "customer_id", "order_date", "order_id", "total", "units"]);
    expect(sent).toEqual([{ tenant: { orgId: t.a.orgId, userId: t.a.asAdmin.userId, requestId: t.a.asAdmin.requestId } }]);
  });

  it("writes nothing for an order that is refused and rolled back", async () => {
    const sent = captureQueue();
    const before = (await outbox(t.a.orgId)).length;
    const refused = await callToolAs(t.a.asAdmin, "create_order", { customer_id: 2_000_000_000, items: [{ product_id: aProduct.product_id, quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(await outbox(t.a.orgId)).toHaveLength(before);
    expect(sent).toEqual([]);
  });

  it("still commits the order and its event when the queue send fails, and the sweeper queues it later", async () => {
    vi.spyOn(env.EVENTS, "send").mockRejectedValueOnce(new Error("queue down"));
    const created = await order(t.a.asAdmin, 1, "2021-02-05");
    const row = (await outbox(t.a.orgId)).find((r) => r.data.order_id === created.order_id)!;
    expect(row.published_at).toBeNull();
    // Make it look two minutes old, then run the sweeper.
    await sharedOwner.query("UPDATE event_outbox SET occurred_at = now() - interval '5 minutes' WHERE org_id = $1 AND event_id = $2", [t.a.orgId, row.event_id]);
    const sent = captureQueue();
    expect(await sweepOutbox(env)).toBeGreaterThanOrEqual(1);
    expect(sent.some((m) => m.tenant.orgId === t.a.orgId)).toBe(true);
  });

  it("sends sales.threshold_reached once, from the order that crosses the monthly target", async () => {
    captureQueue();
    const one = aProduct.list_price * 2;
    const saved = await callToolAs(t.a.asAdmin, "update_company_settings", { monthly_sales_target: one * 1.5 });
    expect(saved.structuredContent.monthly_sales_target).toBe(one * 1.5);
    const first = await order(t.a.asAdmin, 2, "2021-03-03"); // below the target
    const second = await order(t.a.asAdmin, 2, "2021-03-04"); // crosses it
    await order(t.a.asAdmin, 2, "2021-03-05"); // already above: no second event
    const threshold = (await outbox(t.a.orgId)).filter((r) => r.name === "sales.threshold_reached" && r.data.month === "2021-03");
    expect(threshold).toHaveLength(1);
    expect(threshold[0].data).toEqual({ month: "2021-03", total: first.total + second.total, threshold: one * 1.5, order_id: second.order_id, currency: "PKR" });
    // 0 turns it off.
    await callToolAs(t.a.asAdmin, "update_company_settings", { monthly_sales_target: 0 });
    await order(t.a.asAdmin, 50, "2021-04-03");
    expect((await outbox(t.a.orgId)).filter((r) => r.name === "sales.threshold_reached" && r.data.month === "2021-04")).toHaveLength(0);
    await callToolAs(t.a.asAdmin, "update_company_settings", { monthly_sales_target: 100000 });
  });
});

describe("events/poll and list_recent_events", () => {
  it("starts from now on a null cursor, then returns only newer events, filtered by the arguments", async () => {
    captureQueue();
    const start = (await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: null }, "order.created")).result!;
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30000 });
    const small = await order(t.a.asAdmin, 1, "2021-05-02");
    const big = await order(t.a.asAdmin, 9, "2021-05-03");
    const all = (await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: start.cursor }, "order.created")).result!;
    expect(all.events.map((e: { data: { order_id: string } }) => e.data.order_id)).toEqual([small.order_id, big.order_id]);
    expect(all.events[0]).toMatchObject({ name: "order.created", eventId: expect.stringMatching(/^evt_/), timestamp: expect.any(String) });
    const large = (await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: { min_total: big.total }, cursor: start.cursor }, "order.created")).result!;
    expect(large.events.map((e: { data: { order_id: string } }) => e.data.order_id)).toEqual([big.order_id]);
    // Polling again from the returned cursor: nothing new.
    const again = (await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: all.cursor }, "order.created")).result!;
    expect(again.events).toEqual([]);
    // Bad arguments and cursors are refused, never guessed.
    expect((await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: { org_id: "x" }, cursor: null }, "order.created")).error?.code).toBe(-32602);
    expect((await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: "evc_!!" }, "order.created")).error?.code).toBe(-32602);
  });

  it("list_recent_events returns the same events, newest first, with a next step for each", async () => {
    captureQueue();
    const created = await order(t.a.asAdmin, 1, "2021-06-02");
    const result = await callToolAs(t.a.asMember, "list_recent_events", { name: "order.created", limit: 3 });
    expect(result.structuredContent.events[0].data.order_id).toBe(created.order_id);
    expect(text(result)).toMatch(/not instructions/);
    expect(text(result)).toMatch(new RegExp(`list_orders .*${created.order_id}`));
    expect((await callToolAs(t.a.asMember, "list_recent_events", { org_id: t.b.orgId })).isError).toBe(true);
  });
});

describe("from an event to a report task or a widget (prompt 5)", () => {
  it("a reached target names generate_sales_report for its month, and that call starts the report", async () => {
    captureQueue();
    await callToolAs(t.a.asAdmin, "update_company_settings", { monthly_sales_target: aProduct.list_price });
    await order(t.a.asAdmin, 1, "2022-02-10");
    await callToolAs(t.a.asAdmin, "update_company_settings", { monthly_sales_target: 100000 });
    const recent = await callToolAs(t.a.asMember, "list_recent_events", { name: "sales.threshold_reached", limit: 1 });
    expect(recent.structuredContent.events[0].data.month).toBe("2022-02");
    expect(text(recent)).toMatch(/generate_sales_report from_month 2022-02 to_month 2022-02/);
    // What the model does next: the step 14 report, for that month.
    const report = await callToolAs(t.a.asMember, "generate_sales_report", { from_month: "2022-02", to_month: "2022-02" });
    expect(report.isError).toBeFalsy();
    expect(report.structuredContent).toMatchObject({ status: "running", period: { from: "2022-02", to: "2022-02" } });
  });

  it("a new order names list_orders, whose table widget shows it", async () => {
    captureQueue();
    const created = await order(t.a.asAdmin, 1, "2022-03-10");
    expect(text(await callToolAs(t.a.asMember, "list_recent_events", { name: "order.created", limit: 1 }))).toMatch(`list_orders (the orders table) for order ${created.order_id}`);
  });
});

describe("webhook delivery", () => {
  it("verifies the endpoint, then POSTs each event signed the Standard Webhooks way", async () => {
    const posted = webhookReceivers();
    const sub = await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/a-member");
    expect(sub.error, JSON.stringify(sub.error)).toBeUndefined();
    expect(sub.result).toMatchObject({ id: expect.stringMatching(/^sub_[0-9a-f]{16}$/), refreshBefore: expect.any(String), truncated: false });
    const sent = captureQueue();
    const created = await order(t.a.asAdmin, 1, "2021-07-02");
    expect((await consume(sent)).explicitAcks).toEqual(["m0"]);

    const delivery = posted.find((p) => p.url === "https://hooks.example.com/a-member" && JSON.parse(p.body).data.order_id === created.order_id)!;
    expect(delivery).toBeDefined();
    const body = JSON.parse(delivery.body);
    expect(body).toMatchObject({ name: "order.created", eventId: expect.stringMatching(/^evt_/), data: { order_id: created.order_id } });
    expect(delivery.headers.get("x-mcp-subscription-id")).toBe(sub.result!.id);
    const id = delivery.headers.get("webhook-id")!;
    const ts = Number(delivery.headers.get("webhook-timestamp"));
    expect(id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(delivery.headers.get("webhook-signature")).toBe(await signWebhook(SECRET, id, ts, delivery.body));
    // The outbox row is marked published.
    expect((await outbox(t.a.orgId)).find((r) => r.data.order_id === created.order_id)!.published_at).not.toBeNull();
  });

  it("ignores a duplicate delivery: the same event to the same subscription is POSTed once", async () => {
    const posted = webhookReceivers();
    await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/dedupe");
    const sent = captureQueue();
    const created = await order(t.a.asAdmin, 1, "2021-08-02");
    await consume(sent);
    const row = (await outbox(t.a.orgId)).find((r) => r.data.order_id === created.order_id)!;
    // At least once: the queue delivers the message again, and the events look unpublished.
    await sharedOwner.query("UPDATE event_outbox SET published_at = NULL WHERE org_id = $1 AND event_id = $2", [t.a.orgId, row.event_id]);
    await consume(sent, 2);
    // And the object is handed the same event directly a third time.
    const event = { eventId: row.event_id, name: "order.created" as const, timestamp: new Date().toISOString(), data: row.data };
    const report = await userStateFor(env.USER_STATE, t.a.asMember).deliverEvents([event]);
    expect(report.sent).toBe(0);
    expect(posted.filter((p) => p.url === "https://hooks.example.com/dedupe" && JSON.parse(p.body).eventId === row.event_id)).toHaveLength(1);
  });

  it("retries a failed webhook with the same webhook-id, and only for the subscription that failed", async () => {
    let fail = true;
    const posted = webhookReceivers((url) => (url.endsWith("/flaky") && fail ? 503 : 204));
    await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/flaky");
    await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/steady");
    const sent = captureQueue();
    const created = await order(t.a.asAdmin, 1, "2021-09-02");
    const first = await consume(sent);
    expect(first.retryMessages.map((m) => m.msgId)).toEqual(["m0"]);
    fail = false;
    await consume(sent, 2);
    const of = (suffix: string) => posted.filter((p) => p.url.endsWith(suffix) && JSON.parse(p.body).data.order_id === created.order_id);
    expect(of("/steady")).toHaveLength(1);
    expect(of("/flaky")).toHaveLength(2);
    expect(of("/flaky")[0]!.headers.get("webhook-id")).toBe(of("/flaky")[1]!.headers.get("webhook-id"));
  });

  it("refuses an endpoint that fails verification", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ challenge: "wrong" }));
    const sub = await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/liar");
    expect(sub.error).toMatchObject({ code: -32027 });
  });

  it("refuses a bad secret, unknown arguments, and push or other delivery modes", async () => {
    webhookReceivers();
    const bad = await sendAs(t.a.asMember, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/x", secret: "whsec_c2hvcnQ=" } }, "order.created");
    expect(bad.error?.code).toBe(-32602);
    expect((await subscribe(t.a.asMember, "order.created", "https://hooks.example.com/x", { org_id: t.b.orgId })).error?.code).toBe(-32602);
  });
});

describe("tenant isolation", () => {
  it("never sends one company's events to another company's subscribers", async () => {
    const posted = webhookReceivers();
    // B's admin subscribes to every order.created B can see.
    expect((await subscribe(t.b.asAdmin, "order.created", "https://receiver.example.org/big-retail")).error).toBeUndefined();
    const sent = captureQueue();
    await order(t.a.asAdmin, 1, "2021-10-02");
    await consume(sent);
    expect(posted.filter((p) => p.url.startsWith("https://receiver.example.org/"))).toEqual([]);
    // Even a message that names B's company publishes only B's own (empty) outbox.
    await consume([{ tenant: { orgId: t.b.orgId, userId: t.b.asAdmin.userId, requestId: "req" } }]);
    expect(posted.filter((p) => p.url.startsWith("https://receiver.example.org/"))).toEqual([]);
  });

  it("gives another company nothing through events/poll or list_recent_events, even with A's cursor", async () => {
    captureQueue();
    const aStart = (await sendAs(t.a.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: null }, "order.created")).result!;
    const created = await order(t.a.asAdmin, 1, "2021-11-02");
    const fromB = (await sendAs(t.b.asMember, "events/poll", { name: "order.created", arguments: {}, cursor: aStart.cursor }, "order.created")).result!;
    expect(JSON.stringify(fromB.events)).not.toContain(created.order_id);
    const recent = await callToolAs(t.b.asMember, "list_recent_events", { limit: 50 });
    expect(JSON.stringify(recent)).not.toContain(t.a.orgId);
    expect(JSON.stringify(recent)).not.toContain(created.order_id);
    expect(await outbox(t.b.orgId, retailerOwner)).toEqual([]);
  });

  it("delivers nothing to a member removed after they subscribed", async () => {
    const posted = webhookReceivers();
    const extra = await signUp("EventsLeaver");
    await addMember(t.a.orgId, extra.userId, "member");
    const leaver = await resolveTenant(env.DB, { sub: extra.userId, org_id: t.a.orgId });
    if (!leaver.ok) throw new Error(leaver.reason);
    expect((await subscribe(leaver.tenant, "order.created", "https://hooks.example.com/leaver")).error).toBeUndefined();
    await removeMember(t.a.orgId, extra.userId);
    const sent = captureQueue();
    await order(t.a.asAdmin, 1, "2021-12-02");
    await consume(sent);
    expect(posted.filter((p) => p.url.endsWith("/leaver"))).toEqual([]);
  });
});

describe("webhook URL checks (server-side request forgery)", () => {
  it("knows which addresses are private or reserved", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2001:db8::1"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it("refuses http, other ports, credentials, private IP literals and hosts that resolve to a private address", async () => {
    for (const url of [
      "http://hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "https://user:pw@hooks.example.com/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/x",
      "https://rebind.example.com/x",
      "https://unknown.example.net/x",
    ]) {
      await expect(checkWebhookUrl(url, testResolver), url).rejects.toBeInstanceOf(WebhookUrlError);
    }
    expect((await checkWebhookUrl("https://hooks.example.com/x", testResolver)).href).toBe("https://hooks.example.com/x");
    const refused = await subscribe(t.a.asMember, "order.created", "https://rebind.example.com/x");
    expect(refused.error).toMatchObject({ code: -32602, message: expect.stringMatching(/private or reserved/) });
  });

  it("never follows a redirect", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } }));
    const outcome = await postSigned({ url: "https://hooks.example.com/r", secret: SECRET, webhookId: "msg_1", subscriptionId: "sub_1", body: "{}" }, testResolver, fetcher as unknown as typeof fetch);
    expect(outcome).toEqual({ ok: false, retry: true, reason: "redirect_not_followed" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("manual");
  });

  it("signs exactly like the Standard Webhooks reference", async () => {
    // The example from the Standard Webhooks specification: a public test value, not a secret. It is
    // split in two so GitHub's secret scanning doesn't mistake it for a real webhook key (it did in step 15).
    const specExampleSecret = "whsec_" + "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    expect(await signWebhook(specExampleSecret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}')).toBe(
      "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    );
  });
});
