import { env, exports } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../../src/db";
import { confirmationOf, mcpRequest } from "../helpers";
import { connect, registerClient } from "../oauth-flow";
import { B_MARKERS, leakMarkers, makeTwoTenants, type TwoTenants } from "../tenancy/two-tenants";

/**
 * Step 17: integration tests over MCP, as two real users.
 *
 * The other tool tests hand serveMcp() a ready-made tenant, the way index.ts
 * does after it has checked the token. These go through the front door instead:
 * each user signs up with Better Auth, connects through the OAuth flow (PKCE and
 * consent, as Claude and ChatGPT do), and every call is a POST /mcp with that
 * user's bearer token. So sign-in, token checks, scopes, the membership re-check,
 * input validation, the tenant router and the confirmation step all run.
 *
 * Alice is the admin of a shared-tier company (rows in the shared database).
 * Bilal is the admin of an enterprise company with its own database, holding
 * marker rows nobody else has (test/tenancy/two-tenants.ts).
 */

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, any> };
type Rpc = { result?: Record<string, any>; error?: { code: number; message: string } };

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;
let alice: string; // Alice's access token (company A, shared tier)
let bilal: string; // Bilal's access token (company B, enterprise tier)

/** One JSON-RPC call to /mcp with a bearer token, as an MCP client sends it. */
async function rpc(token: string | undefined, method: string, params: Record<string, unknown>, name?: string): Promise<{ status: number; body: Rpc }> {
  const response = await exports.default!.fetch(mcpRequest(method, params, name, token));
  const raw = await response.text();
  return { status: response.status, body: raw ? (JSON.parse(raw) as Rpc) : {} };
}

/**
 * tools/call over MCP. A destructive tool first answers with a confirmation
 * (step 16); this answers it the way a user in a client without forms would,
 * by sending the token back with the word.
 */
async function call(token: string, tool: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const first = await rpc(token, "tools/call", { name: tool, arguments: args }, tool);
  expect(first.status, `${tool}: HTTP ${first.status}`).toBe(200);
  const asked = confirmationOf(first.body.result);
  if (!asked) return first.body.result as ToolResult;
  const second = await rpc(token, "tools/call", { name: tool, arguments: { ...args, confirmation_token: asked.confirmation_token, confirm: asked.word } }, tool);
  expect(second.status).toBe(200);
  return second.body.result as ToolResult;
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

/** The read tools a sales manager uses day to day, with arguments that reach company data. */
const READS: [string, Record<string, unknown>][] = [
  ["list_orders", { limit: 50 }],
  ["get_sales_summary", { group_by: "customer", limit: 24 }],
  ["get_sales_summary", { group_by: "product", limit: 24 }],
  ["answer_business_question", { question: "top_customers", limit: 20 }],
  ["look_up_ids", { customer: "a", product: "e" }],
  ["find_products", { query: "secret widget for washing clothes and laundry", limit: 5 }],
  ["search_sales_policy", { question: "Is there a secret rebate for platinum buyers on washing powder?" }],
  ["get_company_settings", {}],
  ["list_company_members", {}],
  ["list_my_companies", {}],
  ["view_draft", {}],
  ["list_recent_events", {}],
];

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
  // Each admin connects their own AI app, the way they would from Claude or ChatGPT.
  alice = await connect(t.a.admin.cookie, await registerClient());
  bilal = await connect(t.b.admin.cookie, await registerClient());
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));

describe("the front door", () => {
  it("refuses /mcp with no token and with a made-up one, before any tool runs", async () => {
    expect((await rpc(undefined, "tools/call", { name: "list_orders", arguments: {} }, "list_orders")).status).toBe(401);
    expect((await rpc("not-a-token", "tools/call", { name: "list_orders", arguments: {} }, "list_orders")).status).toBe(401);
  });

  it("gives both users the same tools and resources: nothing in the lists depends on the company", async () => {
    const tools = async (token: string) => ((await rpc(token, "tools/list", {})).body.result!.tools as { name: string }[]).map((x) => x.name).sort();
    const resources = async (token: string) => ((await rpc(token, "resources/list", {})).body.result!.resources as { uri: string }[]).map((x) => x.uri).sort();
    const aliceTools = await tools(alice);
    // 29: load_sample_data is registered only on demo servers (DEMO_MODE), and the tests run with it off (step 17 removed start_sales_report and compare_designs).
    expect(aliceTools).toHaveLength(29);
    expect(await tools(bilal)).toEqual(aliceTools);
    expect(await resources(bilal)).toEqual(await resources(alice));
  });

  it("refuses arguments the schema doesn't allow, including a company id", async () => {
    const result = await call(alice, "list_orders", { org_id: t.b.orgId });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/validation/i);
  });
});

describe("each user sees only their own company", () => {
  it("none of Alice's reads returns anything of Bilal's company", async () => {
    for (const [tool, args] of READS) {
      const everything = JSON.stringify(await call(alice, tool, args));
      for (const marker of leakMarkers(t)) expect(everything, `${tool} leaked ${marker}`).not.toContain(marker);
    }
  });

  it("Bilal, with his own token, does find his marker rows, so Alice's empty answers mean something", async () => {
    expect(textOf(await call(bilal, "list_orders", { customer_id: t.bCustomerId }))).toContain(B_MARKERS.order);
    expect(textOf(await call(bilal, "get_company_settings"))).toContain(B_MARKERS.settingsCurrency);
    expect(textOf(await call(bilal, "search_sales_policy", { question: "Is there a secret rebate for platinum buyers on washing powder?" }))).toContain(
      "40%",
    );
  });

  it("Bilal's own ids, sent by Alice, find nothing", async () => {
    const byCustomer = await call(alice, "list_orders", { customer_id: t.bCustomerId });
    expect(byCustomer.structuredContent?.total_matching).toBe(0);
    const byProduct = await call(alice, "list_orders", { product_id: t.bProductId });
    expect(byProduct.structuredContent?.total_matching).toBe(0);
  });
});

describe("writes stay in the writer's company", () => {
  it("Alice's settings change shows for Alice and never for Bilal", async () => {
    const changed = await call(alice, "update_company_settings", { large_order_threshold: 424242 });
    expect(changed.isError, textOf(changed)).toBeFalsy();
    expect(JSON.stringify(await call(alice, "get_company_settings"))).toContain("424242");

    const bilals = JSON.stringify(await call(bilal, "get_company_settings"));
    expect(bilals).not.toContain("424242");
    expect(bilals).toContain("777777"); // Bilal's own threshold is untouched
  });

  it("Alice's new order is recorded in her company; Bilal's order count doesn't move", async () => {
    const bBefore = (await call(bilal, "list_orders", { limit: 1 })).structuredContent!.total_matching as number;
    const aBefore = (await call(alice, "list_orders", { limit: 1 })).structuredContent!.total_matching as number;
    const { rows } = await sharedOwner.query<{ customer_id: number; product_id: number }>(
      `SELECT (SELECT min(customer_id) FROM customers WHERE org_id = $1)::int AS customer_id,
              (SELECT min(product_id) FROM products WHERE org_id = $1)::int AS product_id`,
      [t.a.orgId],
    );
    const created = await call(alice, "create_order", { customer_id: rows[0]!.customer_id, items: [{ product_id: rows[0]!.product_id, quantity: 3 }] });
    expect(created.isError, textOf(created)).toBeFalsy();

    expect((await call(alice, "list_orders", { limit: 1 })).structuredContent!.total_matching).toBe(aBefore + 1);
    expect((await call(bilal, "list_orders", { limit: 1 })).structuredContent!.total_matching).toBe(bBefore);
  });

  it("Bilal's draft order lives under his name only: Alice's draft stays empty", async () => {
    const { rows } = await retailerOwner.query<{ product_id: number }>("SELECT min(product_id)::int AS product_id FROM products WHERE org_id = $1", [t.b.orgId]);
    const added = await call(bilal, "add_to_draft", { items: [{ product_id: rows[0]!.product_id, quantity: 2 }] });
    expect(added.isError, textOf(added)).toBeFalsy();
    expect((await call(bilal, "view_draft")).structuredContent?.empty).toBe(false);
    expect((await call(alice, "view_draft")).structuredContent?.empty).toBe(true);
  });
});
