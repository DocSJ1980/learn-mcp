import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES } from "../../src/compare-designs";
import { QUESTION_NAMES } from "../../src/business-questions";
import { createClient, forTenant } from "../../src/db";
import { resolveEnvelope, resolveTenant, tenantEnvelope, tenantKey, type TenantContext } from "../../src/tenant";
import { createTenantRouter, TenantPlacementChangedError } from "../../src/tenant-router";
import { authFetch, callToolAs, sendAs, text } from "../helpers";
import { B_MARKERS, leakMarkers, makeTwoTenants, type TwoTenants } from "./two-tenants";

/**
 * Step 07's cross-tenant suite (book lessons 18.13 and 19.12): act as company A
 * (shared tier) and try every way across to company B (enterprise tier, its own
 * database). Every attempt must fail, and must fail without telling A anything
 * about B. Results are recorded in TENANCY.md, section 4.
 */

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));

/**
 * Fails the test if anything of B's appears anywhere in a response. `echoed`
 * is what A itself sent (an email it typed, a URI it guessed): a reply that
 * repeats A's own input back tells A nothing about B, so it is cut out first.
 */
function expectNoLeak(label: string, response: unknown, echoed: string[] = []) {
  let everything = JSON.stringify(response);
  for (const own of echoed) everything = everything.replaceAll(own, "<A's own input>");
  for (const marker of leakMarkers(t)) expect(everything, `${label} leaked ${marker}`).not.toContain(marker);
}

const count = async (client: Client, sql: string, params: unknown[]) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n;
const bOrders = () => count(retailerOwner, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.b.orgId]);
const memberRole = async (orgId: string, userId: string) =>
  (await env.DB.prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).first<{ role: string }>())?.role ?? null;

describe("the two companies", () => {
  it("are on different tiers and different databases", async () => {
    expect(t.a.asAdmin.tier).toBe("shared");
    expect(t.b.asAdmin.tier).toBe("enterprise");
    expect(await bOrders()).toBeGreaterThan(0);
    expect(await count(sharedOwner, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.b.orgId])).toBe(0);
  });
});

describe("1. every tool, as A, aimed at B", () => {
  /** B's ids and names, sent through every tool that takes an argument. */
  const readCalls = (): [string, Record<string, unknown>][] => [
    ["describe_schema", { include_staging: true }],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
    ...COMPARISON_NAMES.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
    ["get_sales_summary", { group_by: "month", limit: 24 }],
    ["get_sales_summary", { group_by: "product", limit: 24 }],
    ["get_sales_summary", { group_by: "customer", limit: 24 }],
    ["list_orders", { limit: 50 }],
    ["list_orders", { customer_id: t.bCustomerId }],
    ["list_orders", { product_id: t.bProductId }],
    ["list_orders", { from: "2026-01-15", to: "2026-01-15" }],
    ["get_company_settings", {}],
    ["list_company_members", {}],
    ["list_my_companies", {}],
    // Step 8: searches by meaning, including B's own secret words.
    // B's own words, reworded so the echoed question isn't itself the marker.
    ["search_sales_policy", { question: "Is there a secret rebate for platinum buyers on washing powder?" }],
    ["search_sales_policy", { question: "Can I give a new customer 15% off?" }],
    ["search_sales_policy", { question: "What is the capital of France?" }],
    ["find_products", { query: "secret widget for washing clothes and laundry", limit: 5 }],
    ["find_products", { query: "something for washing clothes", limit: 5 }],
    // Step 9: the order form's customer and product lists, and the calls a
    // widget makes back through the host (they are ordinary tool calls).
    ["open_order_form", {}],
    ["look_up_ids", { customer: "ar", product: "er" }],
    ["look_up_ids", { customer: "Mart", product: "SR-1001" }],
  ];

  it("no read tool returns anything of B's, as A's admin or member", async () => {
    for (const who of [t.a.asAdmin, t.a.asMember]) {
      for (const [tool, args] of readCalls()) {
        const result = await callToolAs(who, tool, args);
        expectNoLeak(`${who.role} ${tool} ${JSON.stringify(args)}`, result);
      }
    }
  });

  it("guessed ids: B's customer and product filter to nothing, exactly like ids nobody has", async () => {
    for (const filter of [{ customer_id: t.bCustomerId }, { product_id: t.bProductId }]) {
      const guessed = await callToolAs(t.a.asAdmin, "list_orders", filter);
      const nobody = await callToolAs(t.a.asAdmin, "list_orders", Object.fromEntries(Object.keys(filter).map((k) => [k, 2_000_000_000])));
      expect(guessed.structuredContent.total_matching).toBe(0);
      expect(guessed.structuredContent.orders).toEqual(nobody.structuredContent.orders);
    }
  });

  it("a forged page cursor that points at B's order shows only A's orders", async () => {
    const first = await callToolAs(t.a.asAdmin, "list_orders", { limit: 1 });
    const real = JSON.parse(atob(first.structuredContent.next_cursor.replaceAll("-", "+").replaceAll("_", "/")));
    const forged = btoa(JSON.stringify({ ...real, d: "2026-01-16", id: B_MARKERS.order })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const page = await callToolAs(t.a.asAdmin, "list_orders", { limit: 50, cursor: forged });
    expectNoLeak("forged cursor", page);
  });

  it("create_order with B's customer and product is refused, and writes nothing anywhere", async () => {
    const before = { b: await bOrders(), a: await count(sharedOwner, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.a.orgId]) };
    const result = await callToolAs(t.a.asAdmin, "create_order", { customer_id: t.bCustomerId, items: [{ product_id: t.bProductId, quantity: 1 }] });
    expect(result.isError).toBe(true);
    expectNoLeak("create_order", result);
    expect(await bOrders()).toBe(before.b);
    expect(await count(sharedOwner, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.a.orgId])).toBe(before.a);
  });

  it("update_company_settings as A's admin changes A only; B keeps its own", async () => {
    expect((await callToolAs(t.a.asAdmin, "update_company_settings", { currency: "EUR", sales_threshold: 1 })).isError).toBeFalsy();
    const b = (await retailerOwner.query("SELECT currency, sales_threshold::float8 AS t FROM company_settings WHERE org_id = $1", [t.b.orgId])).rows[0];
    expect(b).toEqual({ currency: B_MARKERS.settingsCurrency, t: 777777 });
    expect((await callToolAs(t.b.asMember, "get_company_settings", {})).structuredContent.currency).toBe(B_MARKERS.settingsCurrency);
  });

  it("remove_member on B's member answers exactly like an unknown email, and B's member stays", async () => {
    const theirs = await callToolAs(t.a.asAdmin, "remove_member", { email: t.b.member.email });
    const nobody = await callToolAs(t.a.asAdmin, "remove_member", { email: "nobody-at-all@example.test" });
    expect(theirs.isError).toBe(true);
    expect(text(theirs).replace(t.b.member.email, "X")).toBe(text(nobody).replace("nobody-at-all@example.test", "X"));
    expect(await memberRole(t.b.orgId, t.b.member.userId)).toBe("member");
  });

  it("invite_member for B's member creates an invitation to A only; B's memberships and invitations are untouched", async () => {
    const result = await callToolAs(t.a.asAdmin, "invite_member", { email: t.b.member.email });
    expect(result.isError, text(result)).toBeFalsy();
    const rows = await env.DB.prepare(`SELECT "organizationId" FROM "invitation" WHERE "email" = ?`).bind(t.b.member.email).all<{ organizationId: string }>();
    expect(rows.results.map((r) => r.organizationId)).toEqual([t.a.orgId]);
    expect(await memberRole(t.b.orgId, t.b.member.userId)).toBe("member");
    // It says nothing about B: the same answer as for a stranger's email, apart from the email A typed.
    expectNoLeak("invite_member", result, [t.b.member.email]);
    expect(text(result).replaceAll(t.b.member.email, "X")).not.toMatch(/already|member of another|BigRetail/i);
  });

  it("add_policy_document as A's admin, with B's document id, writes A's own document; B's stays as it was", async () => {
    const result = await callToolAs(t.a.asAdmin, "add_policy_document", { document_id: "secret-terms", content: "# A's terms\n\n1. A's own rule.\n" });
    expect(result.structuredContent).toMatchObject({ replaced: false, version: 1 });
    expectNoLeak("add_policy_document", result);
    const bRows = (await retailerOwner.query("SELECT content FROM policy_passages WHERE org_id = $1 AND document_id = 'secret-terms'", [t.b.orgId])).rows;
    expect(bRows).toEqual([{ content: B_MARKERS.policy }]);
  });

  it("no tool accepts a company or user id, so B can't even be named", async () => {
    const { result } = await sendAs(t.a.asAdmin, "tools/list", {});
    for (const tool of result!.tools) {
      const withB = await callToolAs(t.a.asAdmin, tool.name, { org_id: t.b.orgId });
      expect(withB.isError, tool.name).toBe(true);
      expect(text(withB)).toMatch(/Input validation error/i);
    }
  });
});

describe("2. resources and prompts", () => {
  it("the only template is the skills one, and there are no prompts", async () => {
    const templates = (await sendAs(t.a.asAdmin, "resources/templates/list", {})).result!.resourceTemplates as { uriTemplate: string }[];
    for (const { uriTemplate } of templates) expect(uriTemplate.startsWith("skill://")).toBe(true);
    for (const method of ["prompts/list"]) {
      const body = await sendAs(t.a.asAdmin, method, {});
      const items = body.result ? Object.values(body.result).find(Array.isArray) ?? [] : [];
      expect(items, method).toEqual([]);
    }
  });

  it("the only resources are the widget pages and the two skills, listed the same for every company", async () => {
    // A widget page holds no data (the data comes in tool results), so both
    // companies see exactly the same fixed list, with no company in any URI.
    const a = (await sendAs(t.a.asAdmin, "resources/list", {})).result!.resources as { uri: string }[];
    const b = (await sendAs(t.b.asAdmin, "resources/list", {})).result!.resources as { uri: string }[];
    expect(a.length).toBeGreaterThan(0);
    expect(a).toEqual(b);
    for (const { uri } of a) {
      expect(uri).toMatch(/^(ui:\/\/stockroom\/[a-z-]+\.html|skill:\/\/(monthly-sales-review|company-playbook)\/SKILL\.md)$/);
      expectNoLeak(uri, a, [uri]);
    }
  });

  it("guessed note, order, settings and widget URIs for B are all refused", async () => {
    const uris = [
      "note://1",
      `note://org:${t.b.orgId}:1`,
      `order://${B_MARKERS.order}`,
      `stockroom://${t.b.orgId}/orders/${B_MARKERS.order}`,
      `stockroom://${t.b.orgId}/settings`,
      "ui://stockroom/dashboard",
    ];
    for (const uri of uris) {
      const body = await sendAs(t.a.asAdmin, "resources/read", { uri });
      expect(body.result?.contents ?? [], uri).toEqual([]);
      expect(body.error, uri).toBeDefined();
      expectNoLeak(uri, body, [uri]);
    }
  });

  it("a guessed prompt (step 3's summarize_notes) is refused", async () => {
    const body = await sendAs(t.a.asAdmin, "prompts/get", { name: "summarize_notes", arguments: {} });
    expect(body.error).toBeDefined();
  });
});

describe("3. Workers KV keys", () => {
  it("A's settings key and B's are different keys, and each holds only its own company", async () => {
    await callToolAs(t.b.asMember, "get_company_settings", {}); // fills B's cache entry
    await callToolAs(t.a.asMember, "get_company_settings", {}); // fills A's
    const a = (await env.SETTINGS_CACHE.get(tenantKey(t.a.asAdmin, "settings"), "json")) as { org: string };
    const b = (await env.SETTINGS_CACHE.get(tenantKey(t.b.asAdmin, "settings"), "json")) as { org: string; settings: { currency: string } };
    expect(a.org).toBe(t.a.orgId);
    expect(b).toMatchObject({ org: t.b.orgId, settings: { currency: B_MARKERS.settingsCurrency } });
  });

  it("A's key space lists none of B's keys, and no key part can climb into B's", async () => {
    const listed = await env.SETTINGS_CACHE.list({ prefix: tenantKey(t.a.asAdmin, "settings").replace(/settings$/, "") });
    expect(listed.keys.map((k) => k.name).every((name) => name.startsWith(`org:${t.a.orgId}:`))).toBe(true);
    expect(() => tenantKey(t.a.asAdmin, `x:org:${t.b.orgId}:settings`)).toThrow();
    expect(() => tenantKey(t.a.asAdmin, "..", "settings")).not.toThrow(); // dots are allowed, but stay inside A's prefix
    expect(tenantKey(t.a.asAdmin, "..", "settings").startsWith(`org:${t.a.orgId}:`)).toBe(true);
  });

  it("A's update clears only A's cached copy; B's cache entry survives", async () => {
    await callToolAs(t.b.asMember, "get_company_settings", {});
    await callToolAs(t.a.asAdmin, "update_company_settings", { fiscal_year_start_month: 3 });
    expect(await env.SETTINGS_CACHE.get(tenantKey(t.a.asAdmin, "settings"))).toBeNull();
    expect(await env.SETTINGS_CACHE.get(tenantKey(t.b.asAdmin, "settings"))).not.toBeNull();
  });

  it("a copy of B's settings planted under A's key is ignored", async () => {
    const bEntry = await env.SETTINGS_CACHE.get(tenantKey(t.b.asAdmin, "settings"));
    await env.SETTINGS_CACHE.put(tenantKey(t.a.asAdmin, "settings"), bEntry!);
    const read = await callToolAs(t.a.asMember, "get_company_settings", {});
    expect(read.structuredContent.currency).not.toBe(B_MARKERS.settingsCurrency);
    expectNoLeak("planted cache", read);
  });
});

describe("4. a query with its WHERE clause removed", () => {
  const unfiltered = "SELECT org_id, count(*)::int AS n FROM orders GROUP BY org_id";

  it("as A on the shared database, row-level security still shows only A's rows", async () => {
    const rows = await createTenantRouter(env).forTenant(t.a.asAdmin, async (db) => (await db.query(unfiltered)).rows);
    expect(rows.map((r: { org_id: string }) => r.org_id)).toEqual([t.a.orgId]);
  });

  it("as A on B's own database (a routing mistake), row-level security shows nothing of B's", async () => {
    const rows = await forTenant({ databaseUrl: env.HYPERDRIVE_RETAILER.connectionString, orgId: t.a.orgId }, async (db) => (await db.query(unfiltered)).rows);
    expect(rows).toEqual([]);
    const customers = await forTenant({ databaseUrl: env.HYPERDRIVE_RETAILER.connectionString, orgId: t.a.orgId }, async (db) =>
      (await db.query("SELECT name FROM customers")).rows,
    );
    expect(customers).toEqual([]);
  });

  it("with no company set at all, every table on both databases is empty to the connector", async () => {
    for (const url of [env.HYPERDRIVE.connectionString, env.HYPERDRIVE_RETAILER.connectionString]) {
      const rows = await forTenant({ databaseUrl: url, orgId: "org_nobody" }, async (db) => {
        await db.query("SELECT set_config('app.tenant_id', '', true)");
        return (await db.query(unfiltered)).rows;
      });
      expect(rows).toEqual([]);
    }
  });

  it("even the tenants catalog hides B's row from A", async () => {
    const rows = await createTenantRouter(env).forTenant(t.a.asAdmin, async () =>
      forTenant({ databaseUrl: env.HYPERDRIVE.connectionString, orgId: t.a.orgId }, async (db) => (await db.query("SELECT org_id FROM tenants")).rows),
    );
    expect(rows).toEqual([]);
  });
});

describe("4b. search by meaning stays inside the company", () => {
  it("as A on B's own database (a routing mistake), the policy and description searches see nothing of B's", async () => {
    const rows = await forTenant({ databaseUrl: env.HYPERDRIVE_RETAILER.connectionString, orgId: t.a.orgId }, async (db) => [
      ...(await db.query("SELECT content FROM policy_passages")).rows,
      ...(await db.query("SELECT description FROM products WHERE description_embedding IS NOT NULL")).rows,
    ]);
    expect(rows).toEqual([]);
  });

  it("B, searching its own secret rule, finds it, so the marker is searchable and A's empty answer means something", async () => {
    const result = await callToolAs(t.b.asMember, "search_sales_policy", { question: B_MARKERS.policy });
    expect(result.structuredContent.abstained).toBe(false);
    expect(result.structuredContent.passages[0].content).toBe(B_MARKERS.policy);
    const products = await callToolAs(t.b.asMember, "find_products", { query: B_MARKERS.description });
    expect(products.structuredContent.products[0].name).toBe(B_MARKERS.product);
  });

  it("the same question gets each company's own rule: 15% for A (shared plan), 10% for B (enterprise plan)", async () => {
    const question = "How much discount can a sales rep give without approval?";
    const a = await callToolAs(t.a.asMember, "search_sales_policy", { question });
    const b = await callToolAs(t.b.asMember, "search_sales_policy", { question });
    const cites = (r: Record<string, any>) => r.structuredContent.passages.map((p: { citation: string; content: string }) => `${p.citation}: ${p.content}`).join("\n");
    expect(cites(a)).toMatch(/Discounts, line 1: A sales rep may give a discount of up to 15%/);
    expect(cites(b)).toMatch(/Discounts, line 1: A sales rep may give a discount of up to 10%/);
    expectNoLeak("A's discount search", a);
  });
});

describe("5. switching to a company the user doesn't belong to", () => {
  it("a token naming B for A's user is refused at the tenant check", async () => {
    expect(await resolveTenant(env.DB, { sub: t.a.admin.userId, org_id: t.b.orgId })).toMatchObject({ ok: false });
  });

  it("A's user can't make B the active company to connect with", async () => {
    const response = await authFetch("/api/auth/organization/set-active", { organizationId: t.b.orgId }, t.a.admin.cookie, "198.18.1.7");
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("list_my_companies never offers B to A's people", async () => {
    for (const who of [t.a.asAdmin, t.a.asMember]) {
      const result = await callToolAs(who, "list_my_companies", {});
      expectNoLeak("list_my_companies", result);
      expect(result.structuredContent.companies.some((c: { name: string }) => c.name.startsWith("BigRetail"))).toBe(false);
    }
  });

  it("a context that claims A is on B's tier is refused by the router, never routed to B's database", async () => {
    const forged: TenantContext = { ...t.a.asAdmin, tier: "enterprise" };
    await expect(createTenantRouter(env).forTenant(forged, async () => "ran")).rejects.toBeInstanceOf(TenantPlacementChangedError);
    const result = await callToolAs(forged, "list_orders", {});
    expect(result.isError).toBe(true);
    expectNoLeak("forged tier", result);
  });
});

describe("6. access after removal", () => {
  it("a member B's admin removes loses access on the next request, and their queued work stops", async () => {
    // Uses its own member of B, so the other tests' people stay as they were.
    const { signUp, addMember } = await import("../helpers");
    const leaver = await signUp("BigRetailLeaver");
    await addMember(t.b.orgId, leaver.userId, "member");
    const before = await resolveTenant(env.DB, { sub: leaver.userId, org_id: t.b.orgId });
    if (!before.ok) throw new Error(before.reason);
    expect((await callToolAs(before.tenant, "list_orders", { limit: 1 })).isError).toBeFalsy();
    const queued = tenantEnvelope(before.tenant);

    const removed = await callToolAs(t.b.asAdmin, "remove_member", { email: leaver.email });
    expect(removed.isError, text(removed)).toBeFalsy();

    expect(await resolveTenant(env.DB, { sub: leaver.userId, org_id: t.b.orgId })).toMatchObject({ ok: false });
    expect(await resolveEnvelope(env.DB, queued)).toMatchObject({ ok: false });
  });
});
