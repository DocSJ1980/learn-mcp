import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { copyDemoData } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";
import { DRAFT_TTL_MS, userStateFor, WINDOW_MS, WRITE_LIMIT, type Draft } from "../src/user-state";
import { callToolAs, sendAs, text } from "./helpers";

/** Step 11: the draft order and the write limit, kept in one Durable Object per user per company. */
const owner = createClient(env.TEST_OWNER_DATABASE_URL);
const run = crypto.randomUUID().slice(0, 8);
const orgs = [`org_draft_${run}`, `org_other_${run}`] as const;

// A fresh user per test, so no test uses up another's limit or sees its draft.
let n = 0;
const user = (orgId: string = orgs[0], userId = `u_${run}_${n++}`): TenantContext => ({ userId, orgId, role: "admin", tier: "shared", requestId: "req_test" });

let customer: number;
let products: number[];
const orderCount = async () => (await owner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgs[0]])).rows[0].n as number;
const state = (t: TenantContext) => userStateFor(env.USER_STATE, t);

beforeAll(async () => {
  await owner.connect();
  for (const org of orgs) await copyDemoData(owner, org);
  customer = (await owner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [orgs[0]])).rows[0].id;
  products = (await owner.query("SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 2", [orgs[0]])).rows.map((r) => r.product_id);
});
afterAll(() => owner.end());

const add = (t: TenantContext, args: Record<string, unknown>) => callToolAs(t, "add_to_draft", args);

describe("each company and user has their own object", () => {
  it("never shares an object between two companies, even for the same user id", async () => {
    const a = user(orgs[0], `u_same_${run}`);
    const b = user(orgs[1], `u_same_${run}`);
    expect(env.USER_STATE.idFromName(`org:${a.orgId}:user:${a.userId}`).toString()).not.toBe(
      env.USER_STATE.idFromName(`org:${b.orgId}:user:${b.userId}`).toString(),
    );
    await add(a, { customer_id: customer });
    expect((await callToolAs(b, "view_draft", {})).structuredContent.empty).toBe(true);
    await runInDurableObject(state(b), async (_object, ctx) => expect(await ctx.storage.get("draft")).toBeUndefined());
    expect((await callToolAs(a, "view_draft", {})).structuredContent.customer_id).toBe(customer);
  });

  it("doesn't share a draft between two users of one company", async () => {
    const [a, b] = [user(), user()];
    await add(a, { customer_id: customer });
    expect((await callToolAs(b, "view_draft", {})).structuredContent.empty).toBe(true);
  });
});

describe("a draft order built over several calls", () => {
  it("adds up quantities, records one order on submit and clears the draft", async () => {
    const t = user();
    const before = await orderCount();
    await add(t, { customer_id: customer });
    await add(t, { items: [{ product_id: products[0], quantity: 2 }] });
    const second = await add(t, { items: [{ product_id: products[0], quantity: 3 }, { product_id: products[1], quantity: 1 }] });
    expect(second.structuredContent.lines.map((l: { quantity: number }) => l.quantity)).toEqual([5, 1]);
    expect(await orderCount()).toBe(before); // a draft is not a sale
    const saved = await callToolAs(t, "submit_draft", {});
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(saved.structuredContent.units).toBe(6);
    expect(await orderCount()).toBe(before + 1);
    expect((await callToolAs(t, "view_draft", {})).structuredContent.empty).toBe(true);
    expect(text(await callToolAs(t, "submit_draft", {}))).toMatch(/no draft to submit/);
  });

  it("records one order when two submits arrive together", async () => {
    const t = user();
    const before = await orderCount();
    await add(t, { customer_id: customer, items: [{ product_id: products[0], quantity: 1 }] });
    await Promise.all([callToolAs(t, "submit_draft", {}), callToolAs(t, "submit_draft", {})]);
    expect(await orderCount()).toBe(before + 1);
  });

  it("makes no second order when the draft survived a saved submit", async () => {
    const t = user();
    await add(t, { customer_id: customer, items: [{ product_id: products[0], quantity: 1 }] });
    // The state left by a submit that saved the order but never cleared the draft.
    const draft = (await state(t).getDraft())!;
    const first = await callToolAs(t, "submit_draft", {});
    await runInDurableObject(state(t), (_o, ctx) => ctx.storage.put("draft", { ...draft, submitting: true }));
    const before = await orderCount();
    expect(text(await add(t, { items: [{ product_id: products[1], quantity: 1 }] }))).toMatch(/being submitted/);
    const retry = await callToolAs(t, "submit_draft", {});
    expect(text(retry)).toContain(first.structuredContent.order_id);
    expect(await orderCount()).toBe(before);
    expect(await state(t).getDraft()).toBeNull();
  });

  it("keeps an incomplete draft and lets the user finish it", async () => {
    const t = user();
    await add(t, { customer_id: customer });
    expect(text(await callToolAs(t, "submit_draft", {}))).toMatch(/needs a customer and at least one product/);
    expect((await add(t, { items: [{ product_id: products[0], quantity: 1 }] })).isError).toBeFalsy();
  });

  it("refuses ids that aren't the company's, and clear_draft empties the draft", async () => {
    const t = user();
    expect(text(await add(t, { customer_id: 2_000_000 }))).toMatch(/No customer #2000000/);
    expect(text(await add(t, { items: [{ product_id: 2_000_000, quantity: 1 }] }))).toMatch(/No product #2000000/);
    await add(t, { customer_id: customer });
    expect(text(await callToolAs(t, "clear_draft", {}))).toMatch(/cleared/);
    expect(await state(t).getDraft()).toBeNull();
  });
});

describe(`at most ${WRITE_LIMIT} write calls per user per minute`, () => {
  it("lets exactly 20 of 30 truly simultaneous calls through", async () => {
    const t = user();
    const results = await Promise.all(Array.from({ length: 30 }, () => state(t).takeWrite()));
    expect(results.filter((r) => r.ok)).toHaveLength(WRITE_LIMIT);
  });

  it("holds for 30 simultaneous tool calls, with an error that says when to retry", async () => {
    const t = user();
    const results = await Promise.all(Array.from({ length: 30 }, () => add(t, { customer_id: customer })));
    const refused = results.filter((r) => r.isError);
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    expect(text(refused[0]!)).toMatch(/RATE_LIMITED.*Nothing was changed.*Try again in \d+ seconds/s);
  });

  it("guards every tool that isn't read-only, and no read", async () => {
    const t = user();
    for (let i = 0; i < WRITE_LIMIT; i++) await state(t).takeWrite();
    const { result } = await sendAs(t, "tools/list", {});
    const args: Record<string, Record<string, unknown>> = {
      add_to_draft: { customer_id: customer },
      clear_draft: {},
      submit_draft: {},
      create_order: { customer_id: customer, items: [{ product_id: products[0], quantity: 1 }] },
      update_company_settings: { currency: "PKR" },
      update_company_playbook: { monthly_order_target: 5 },
      invite_member: { email: "someone@example.test" },
      remove_member: { email: "someone@example.test" },
      add_policy_document: { document_id: "test-doc", content: "# Test\n\n1. A rule." },
      bulk_import_orders: { csv: "order_ref,order_date,customer,product_code,quantity\nINV-1,2025-01-02,Al-Noor Mart,SR-1001,1" },
      start_sales_report: { year: 2025 },
      generate_sales_report: { year: 2025 },
      approve_report: { report_id: "rpt_00000000000000000000000000000000" },
      confirm_sales_report: { report_id: "rpt_00000000000000000000000000000000", build: true },
      cancel_sales_report: { report_id: "rpt_00000000000000000000000000000000" },
    };
    const writes = result!.tools.filter((tool: { annotations: { readOnlyHint: boolean } }) => !tool.annotations.readOnlyHint).map((tool: { name: string }) => tool.name);
    expect(writes.sort()).toEqual(Object.keys(args).sort());
    const before = await orderCount();
    // Step 16: destructive tools count a write only once confirmed (callToolAs confirms). cancel_sales_report
    // looks the report up first, and an unknown report is answered without any write, so it may say so instead.
    for (const name of writes) {
      expect(text(await callToolAs(t, name, args[name]!)), name).toMatch(name === "cancel_sales_report" ? /RATE_LIMITED|^No report/ : /RATE_LIMITED/);
    }
    expect(await orderCount()).toBe(before);
    expect((await callToolAs(t, "view_draft", {})).isError).toBeFalsy();
  });

  it("allows calls again once the minute has passed", async () => {
    const t = user();
    const old = Array.from({ length: WRITE_LIMIT }, () => Date.now() - WINDOW_MS - 1);
    await runInDurableObject(state(t), (_o, ctx) => ctx.storage.put("writes", old));
    expect((await state(t).takeWrite()).ok).toBe(true);
  });
});

describe("the alarm clears a draft left untouched for a day", () => {
  const age = (t: TenantContext, ms: number) =>
    runInDurableObject(state(t), async (_o, ctx) => {
      const draft = (await ctx.storage.get<Draft>("draft"))!;
      await ctx.storage.put("draft", { ...draft, updatedAt: draft.updatedAt - ms });
    });
  const stored = (t: TenantContext) => runInDurableObject(state(t), (_o, ctx) => ctx.storage.get("draft"));

  it("is set 24 hours after the last change, and deletes the old draft", async () => {
    const t = user();
    await add(t, { customer_id: customer });
    const [draft, alarm] = await runInDurableObject(state(t), async (_o, ctx) => [await ctx.storage.get<Draft>("draft"), await ctx.storage.getAlarm()] as const);
    expect(alarm).toBe(draft!.updatedAt + DRAFT_TTL_MS);
    await age(t, DRAFT_TTL_MS);
    expect(await runDurableObjectAlarm(state(t))).toBe(true);
    expect(await stored(t)).toBeUndefined();
  });

  it("keeps a draft touched since the alarm was set", async () => {
    const t = user();
    await add(t, { customer_id: customer });
    await runDurableObjectAlarm(state(t));
    expect(await stored(t)).toBeDefined();
  });
});
