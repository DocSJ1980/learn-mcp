import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { copyDemoData, DEMO_ORG_ID } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";
import { callToolAs, text } from "./helpers";

/**
 * list_orders and get_sales_summary, called through the MCP handler as a
 * signed-in user. The tools run as the connector role, through the Worker's
 * Hyperdrive binding; the owner client below only seeds and reads the truth to
 * compare against.
 */
const demo: TenantContext = { userId: "u_demo", orgId: DEMO_ORG_ID, role: "member", tier: "shared", requestId: "req_test" };
const other: TenantContext = { userId: "u_other", orgId: `org_other_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
const empty: TenantContext = { userId: "u_empty", orgId: `org_empty_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
const DEMO_ORDERS = 304;
const DEMO_REVENUE = 5_382_260;

const owner = createClient(env.TEST_OWNER_DATABASE_URL);
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await owner.query(sql, params)).rows[0] as T;

beforeAll(async () => {
  await owner.connect();
  // A second company with a copy of the data, minus its first 100 orders, so its
  // answers differ from the demo company's and a leak would show.
  await copyDemoData(owner, other.orgId);
  await owner.query("DELETE FROM orders WHERE org_id = $1 AND order_id < 'SO-1100'", [other.orgId]);
});
afterAll(() => owner.end());

type Order = { order_id: string; order_date: string; customer_id: number; total: number };

/** Pages through list_orders with these filters until the last page, returning every order seen. */
async function allPages(tenant: TenantContext, filters: Record<string, unknown>, limit: number) {
  const seen: Order[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const result = await callToolAs(tenant, "list_orders", { ...filters, limit, ...(cursor ? { cursor } : {}) });
    expect(result.isError, text(result)).toBeFalsy();
    seen.push(...result.structuredContent.orders);
    cursor = result.structuredContent.next_cursor ?? undefined;
    pages++;
  } while (cursor && pages < 100);
  return { seen, pages };
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first, with no gaps or repeats", async () => {
    const { seen, pages } = await allPages(demo, {}, 50);
    expect(pages).toBe(Math.ceil(DEMO_ORDERS / 50));
    expect(seen).toHaveLength(DEMO_ORDERS);
    expect(new Set(seen.map((o) => o.order_id)).size).toBe(DEMO_ORDERS);
    const keys = seen.map((o) => `${o.order_date} ${o.order_id}`);
    expect(keys).toEqual([...keys].sort().reverse());
    // The page totals add up to the company's revenue, computed by the same rule as answer_business_question.
    expect(Math.round(seen.reduce((n, o) => n + o.total, 0))).toBe(DEMO_REVENUE);
  });

  it("reports how many orders match and returns no cursor on the last page", async () => {
    const first = await callToolAs(demo, "list_orders", { limit: 5 });
    expect(first.structuredContent.total_matching).toBe(DEMO_ORDERS);
    expect(first.structuredContent.orders).toHaveLength(5);
    expect(first.structuredContent.next_cursor).toEqual(expect.any(String));
    expect(text(first)).toMatch(/5 of 304 matching orders/);

    const all = await callToolAs(demo, "list_orders", { limit: 50, from: "2025-12-01" });
    const n = all.structuredContent.total_matching as number;
    expect(n).toBeLessThanOrEqual(50); // fits on one page, so the test below means something
    expect(all.structuredContent.next_cursor).toBeNull();
  });

  it("filters by date range, matching the database", async () => {
    const filters = { from: "2025-03-01", to: "2025-05-31" };
    const { seen } = await allPages(demo, filters, 50);
    const truth = await one<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN $2 AND $3",
      [DEMO_ORG_ID, filters.from, filters.to],
    );
    expect(truth.n).toBeGreaterThan(0);
    expect(seen).toHaveLength(truth.n);
    for (const o of seen) expect(o.order_date >= filters.from && o.order_date <= filters.to).toBe(true);
  });

  it("filters by customer and by product, matching the database", async () => {
    const pick = await one<{ customer_id: number; product_id: number }>(
      `SELECT o.customer_id, i.product_id FROM orders o JOIN order_items i USING (org_id, order_id)
        WHERE o.org_id = $1 ORDER BY o.order_id LIMIT 1`,
      [DEMO_ORG_ID],
    );
    const byCustomer = await allPages(demo, { customer_id: pick.customer_id }, 50);
    const customerTruth = await one<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = $2",
      [DEMO_ORG_ID, pick.customer_id],
    );
    expect(byCustomer.seen).toHaveLength(customerTruth.n);
    for (const o of byCustomer.seen) expect(o.customer_id).toBe(pick.customer_id);

    const byProduct = await allPages(demo, { product_id: pick.product_id }, 50);
    const productTruth = await one<{ n: number }>(
      "SELECT count(DISTINCT order_id)::int AS n FROM order_items WHERE org_id = $1 AND product_id = $2",
      [DEMO_ORG_ID, pick.product_id],
    );
    expect(byProduct.seen).toHaveLength(productTruth.n);
  });

  it("refuses a cursor from a listing with other filters, and a damaged cursor, with a way forward", async () => {
    const first = await callToolAs(demo, "list_orders", { limit: 5 });
    const cursor = first.structuredContent.next_cursor as string;
    const mismatched = await callToolAs(demo, "list_orders", { limit: 5, from: "2025-01-01", cursor });
    expect(mismatched.isError).toBe(true);
    expect(text(mismatched)).toMatch(/different filters/);
    const damaged = await callToolAs(demo, "list_orders", { limit: 5, cursor: "bm90LWEtY3Vyc29y" });
    expect(damaged.isError).toBe(true);
    expect(text(damaged)).toMatch(/damaged/);
  });

  it("refuses a backwards date range with a fix", async () => {
    const result = await callToolAs(demo, "list_orders", { from: "2025-06-01", to: "2025-01-01" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/backwards/);
  });

  it("keeps a page small enough for the model's context", async () => {
    const result = await callToolAs(demo, "list_orders", { limit: 50 });
    expect(text(result).length).toBeLessThan(6_000);
    expect(JSON.stringify(result.structuredContent).length).toBeLessThan(10_000);
  });
});

describe("list_orders stays inside the caller's company", () => {
  it("lists only the caller's orders", async () => {
    const { seen } = await allPages(other, {}, 50);
    const truth = await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [other.orgId]);
    expect(seen).toHaveLength(truth.n);
    expect(truth.n).toBeLessThan(DEMO_ORDERS);
    expect(seen.every((o) => o.order_id >= "SO-1100")).toBe(true);
  });

  it("answers another company's customer id exactly as it answers an id nobody has", async () => {
    const demoCustomer = await one<{ id: number }>(
      "SELECT customer_id AS id FROM customers WHERE org_id = $1 AND customer_id NOT IN (SELECT customer_id FROM customers WHERE org_id = $2) LIMIT 1",
      [DEMO_ORG_ID, empty.orgId],
    );
    const theirs = await callToolAs(empty, "list_orders", { customer_id: demoCustomer.id });
    const nobodys = await callToolAs(empty, "list_orders", { customer_id: 2_000_000_000 });
    expect(theirs.structuredContent.total_matching).toBe(0);
    expect(text(theirs)).toBe(text(nobodys));
  });

  it("a cursor from another company only continues the caller's own list", async () => {
    const demoPage = await callToolAs(demo, "list_orders", { limit: 5 });
    const result = await callToolAs(empty, "list_orders", { limit: 5, cursor: demoPage.structuredContent.next_cursor });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.orders).toEqual([]);
  });
});

describe("get_sales_summary", () => {
  it("by month: shows the latest months in order and folds the rest into others, adding up to the total", async () => {
    const result = await callToolAs(demo, "get_sales_summary", { group_by: "month", limit: 6 });
    expect(result.isError, text(result)).toBeFalsy();
    const s = result.structuredContent;
    expect(s.rows).toHaveLength(6);
    const months = s.rows.map((r: { label: string }) => r.label);
    expect(months).toEqual([...months].sort());
    expect(s.total.revenue).toBe(DEMO_REVENUE);
    expect(s.total.orders).toBe(DEMO_ORDERS);
    const shown = s.rows.reduce((n: number, r: { revenue: number }) => n + r.revenue, 0);
    expect(Math.round(shown + s.others.revenue)).toBe(DEMO_REVENUE);
    // Months partition orders, so their order counts add up too.
    const shownOrders = s.rows.reduce((n: number, r: { orders: number }) => n + r.orders, 0);
    expect(shownOrders).toBeLessThan(DEMO_ORDERS);
  });

  it("by product and by customer: best first, with ids that work as list_orders filters", async () => {
    for (const group_by of ["product", "customer"] as const) {
      const s = (await callToolAs(demo, "get_sales_summary", { group_by, limit: 5 })).structuredContent;
      const revenues = s.rows.map((r: { revenue: number }) => r.revenue);
      expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
      const shown = s.rows.reduce((n: number, r: { revenue: number }) => n + r.revenue, 0);
      expect(Math.round(shown + (s.others?.revenue ?? 0))).toBe(DEMO_REVENUE);
      expect(s.rows[0].id).toEqual(expect.any(Number));
      const filter = group_by === "product" ? { product_id: s.rows[0].id } : { customer_id: s.rows[0].id };
      const listed = await callToolAs(demo, "list_orders", { ...filter, limit: 1 });
      expect(listed.structuredContent.total_matching).toBeGreaterThan(0);
    }
  });

  it("matches answer_business_question's monthly revenue for the same year", async () => {
    const summary = (await callToolAs(demo, "get_sales_summary", { group_by: "month", from: "2025-01-01", to: "2025-12-31", limit: 12 })).structuredContent;
    const answer = (await callToolAs(demo, "answer_business_question", { question: "monthly_revenue", year: 2025 })).structuredContent;
    const fromAnswer = Object.fromEntries(answer.rows.map((r: { month: string; revenue: number }) => [r.month, r.revenue]));
    for (const row of summary.rows) expect(row.revenue).toBe(fromAnswer[row.label]);
  });

  it("is per company: the other company's total is its own, and an empty company has none", async () => {
    const theirs = (await callToolAs(other, "get_sales_summary", { group_by: "month" })).structuredContent;
    const truth = await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [other.orgId]);
    expect(theirs.total.orders).toBe(truth.n);
    expect(theirs.total.revenue).toBeLessThan(DEMO_REVENUE);
    const none = await callToolAs(empty, "get_sales_summary", { group_by: "customer" });
    expect(none.structuredContent.total).toEqual({ orders: 0, units: 0, revenue: 0 });
    expect(text(none)).toMatch(/No sales/);
  });
});
