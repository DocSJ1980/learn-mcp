import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/business-questions";
import { COMPARISON_NAMES } from "../src/compare-designs";
import { createClient, forTenant, withDb } from "../src/db";
import { callToolAs, text } from "./helpers";
import { makeTwoCompanies, MARKERS, TABLES, type TwoCompanies } from "./two-companies";

/**
 * The data matrix (book lesson 19.12): acting as company A, try every route to
 * company B's rows (every table, every write, one shared connection, every
 * tool) and find nothing. The database is reached as the Worker reaches it:
 * the connector role through the HYPERDRIVE binding, never the owner. The owner
 * client only builds the two companies and counts the truth.
 *
 * NOTES.md records which planted bug this catches and which it can't.
 */
let owner: Client;
let co: TwoCompanies;
const connector = () => env.HYPERDRIVE.connectionString;
const truth = async (table: string, orgId: string) =>
  (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0]!.n;

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
  co = await makeTwoCompanies(owner);
});
afterAll(() => owner.end());

describe("matrix 1: each table, as company A", () => {
  it.each(TABLES)("%s: A sees all of its own rows and none of anyone else's", async (table) => {
    const rows = await forTenant({ databaseUrl: connector(), orgId: co.a.orgId }, async (db) =>
      (await db.query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`)).rows,
    );
    // No WHERE clause here on purpose: only the policy limits what this query sees.
    const expected = await truth(table, co.a.orgId);
    expect(rows).toEqual(expected ? [{ org_id: co.a.orgId, n: expected }] : []);
  });

  it.each(TABLES)("%s: with no company set, the connector sees nothing (fails closed)", async (table) => {
    const n = await withDb(connector(), async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);
    expect(n).toBe(0);
  });
});

describe("matrix 2: writes that must be refused, as company A", () => {
  /** Runs `sql` as A in a transaction that is always rolled back; returns the error or the row count. */
  async function asA(sql: string, params: unknown[]): Promise<{ code?: string; message?: string; rows?: number }> {
    const client = createClient(connector());
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [co.a.orgId]);
      const result = await client.query(sql, params);
      return { rows: result.rowCount ?? 0 };
    } catch (error) {
      const e = error as { code?: string; message?: string };
      return { code: e.code, message: e.message };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      await client.end();
    }
  }

  // One INSERT of a row for company B into each table the connector may write
  // (it may only read the staging tables). Each points at B's own existing rows,
  // so nothing but the policy's WITH CHECK can refuse it.
  it.each(["categories", "customers", "products", "orders", "order_items"])(
    "%s: A can't insert a row for B (WITH CHECK)",
    async (table) => {
      const result = await insertForB(table);
      expect(result.code, JSON.stringify(result)).toBe("42501");
      expect(result.message).toMatch(/row-level security/);
    },
  );

  /** Builds and runs, as A, an insert of a row that belongs to B, using B's real ids. */
  async function insertForB(table: string) {
    const b = co.b.orgId;
    const one = async (sql: string) => (await owner.query(sql, [b])).rows[0];
    switch (table) {
      case "categories":
        return asA("INSERT INTO categories (org_id, name) VALUES ($1, 'Matrix category')", [b]);
      case "customers":
        return asA("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Matrix', 'matrix@b.test', 'Lahore')", [b]);
      case "products": {
        const { id } = await one("SELECT min(category_id) AS id FROM categories WHERE org_id = $1");
        return asA("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Matrix product', 10)", [b, id]);
      }
      case "orders": {
        const { id } = await one("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1");
        return asA("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-MATRIX', $2, '2025-01-01')", [b, id]);
      }
      default: {
        const { product_id } = await one(
          `SELECT max(product_id) AS product_id FROM products WHERE org_id = $1
             AND product_id NOT IN (SELECT product_id FROM order_items WHERE org_id = $1 AND order_id = 'SO-9999')`,
        );
        return asA("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-9999', $2, 1, 10)", [b, product_id]);
      }
    }
  }

  it("A can't move its own row to B (WITH CHECK on UPDATE)", async () => {
    const result = await asA("UPDATE categories SET org_id = $2 WHERE org_id = $1 AND category_id = (SELECT max(category_id) FROM categories WHERE org_id = $1)", [co.a.orgId, co.b.orgId]);
    // A row referenced by products can't move either (foreign key); either way it must not succeed.
    expect(result.rows, JSON.stringify(result)).toBeUndefined();
  });

  it.each(["categories", "customers", "products", "orders", "order_items"])("%s: A's UPDATE and DELETE of B's rows change nothing", async (table) => {
    const before = await truth(table, co.b.orgId);
    const updated = await asA(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [co.b.orgId]);
    const deleted = await asA(`DELETE FROM ${table} WHERE org_id = $1`, [co.b.orgId]);
    expect(updated).toEqual({ rows: 0 });
    expect(deleted).toEqual({ rows: 0 });
    expect(await truth(table, co.b.orgId)).toBe(before);
  });

  it("A's foreign keys can't point at B's rows: an order for B's customer is refused", async () => {
    const { id } = (await owner.query("SELECT customer_id AS id FROM customers WHERE org_id = $1 AND name = $2", [co.b.orgId, MARKERS[0]])).rows[0];
    const aHas = await owner.query("SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2", [co.a.orgId, id]);
    // Ids are per table, not per company, so A has no customer with B's id: the composite key (org_id, customer_id) refuses it.
    expect(aHas.rowCount).toBe(0);
    const result = await asA("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-FK', $2, '2025-01-01')", [co.a.orgId, id]);
    expect(result.code).toBe("23503"); // foreign_key_violation
  });
});

describe("matrix 3: one shared connection, two companies taking turns", () => {
  it("each transaction sees only its company, and between transactions the connection sees nothing", async () => {
    const [nA, nB] = [await truth("orders", co.a.orgId), await truth("orders", co.b.orgId)];
    const client = createClient(connector());
    await client.connect();
    try {
      for (let i = 0; i < 100; i++) {
        const [org, expected] = i % 2 === 0 ? [co.a.orgId, nA] : [co.b.orgId, nB];
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
        const inside = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
        await client.query("COMMIT");
        expect(inside.rows[0]!.n).toBe(expected);
        const between = await client.query<{ n: number; setting: string | null }>(
          "SELECT count(*)::int AS n, current_setting('app.tenant_id', true) AS setting FROM orders",
        );
        expect(between.rows[0]!.n).toBe(0);
        expect(between.rows[0]!.setting || null).toBeNull();
      }
    } finally {
      await client.end();
    }
  });
});

describe("matrix 4: every tool, as company A", () => {
  /** Every tool call A can make, with arguments that reach every query. */
  const calls = (): [string, Record<string, unknown>][] => [
    ["describe_schema", { include_staging: true }],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
    ...COMPARISON_NAMES.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
    ["get_sales_summary", { group_by: "month", limit: 24 }],
    ["get_sales_summary", { group_by: "product", limit: 24 }],
    ["get_sales_summary", { group_by: "customer", limit: 24 }],
    ["list_orders", { limit: 50, from: "2025-12-01" }],
  ];

  it("every answer is complete for A and holds nothing of B's", async () => {
    for (const [tool, args] of calls()) {
      const result = await callToolAs(co.a, tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}: ${text(result)}`).toBeFalsy();
      const everything = JSON.stringify(result);
      for (const marker of MARKERS) expect(everything, `${tool} ${JSON.stringify(args)} leaked ${marker}`).not.toContain(marker);
      expect(everything).not.toContain(co.b.orgId);
    }
  });

  it("A's answers are A's own data, not empty: list_orders and the summary match the database", async () => {
    const listed = await callToolAs(co.a, "list_orders", { limit: 1 });
    expect(listed.structuredContent.total_matching).toBe(await truth("orders", co.a.orgId));
    const summary = await callToolAs(co.a, "get_sales_summary", { group_by: "month" });
    expect(summary.structuredContent.total.orders).toBe(await truth("orders", co.a.orgId));
    const schema = await callToolAs(co.a, "describe_schema", {});
    const orders = schema.structuredContent.tables.find((t: { table: string }) => t.table === "public.orders");
    expect(orders.rows_in_your_company).toBe(await truth("orders", co.a.orgId));
  });

  it("paging through all of A's orders never shows one of B's", async () => {
    let cursor: string | undefined;
    const seen: string[] = [];
    do {
      const page = await callToolAs(co.a, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      seen.push(...page.structuredContent.orders.map((o: { order_id: string }) => o.order_id));
      cursor = page.structuredContent.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(await truth("orders", co.a.orgId));
    expect(seen).not.toContain(MARKERS[3]);
  });

  it("B's ids get the same 'not found' as ids nobody has, in every tool that takes an id", async () => {
    const bCustomer = (await owner.query("SELECT customer_id AS id FROM customers WHERE org_id = $1 AND name = $2", [co.b.orgId, MARKERS[0]])).rows[0].id;
    const bProduct = (await owner.query("SELECT product_id AS id FROM products WHERE org_id = $1 AND name = $2", [co.b.orgId, MARKERS[2]])).rows[0].id;
    const NOBODY = 2_000_000_000;
    const same = (x: string, id: number) => x.replaceAll(String(id), "<id>");

    const listB = await callToolAs(co.a, "list_orders", { customer_id: bCustomer });
    const listNone = await callToolAs(co.a, "list_orders", { customer_id: NOBODY });
    expect(same(text(listB), bCustomer)).toBe(same(text(listNone), NOBODY));
    expect(listB.structuredContent.total_matching).toBe(0);

    const byProductB = await callToolAs(co.a, "list_orders", { product_id: bProduct });
    const byProductNone = await callToolAs(co.a, "list_orders", { product_id: NOBODY });
    expect(same(text(byProductB), bProduct)).toBe(same(text(byProductNone), NOBODY));

    const aCustomer = (await owner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [co.a.orgId])).rows[0].id;
    const aProduct = (await owner.query("SELECT min(product_id) AS id FROM products WHERE org_id = $1", [co.a.orgId])).rows[0].id;
    const orderB = await callToolAs(co.a, "create_order", { customer_id: bCustomer, items: [{ product_id: aProduct, quantity: 1 }] });
    const orderNone = await callToolAs(co.a, "create_order", { customer_id: NOBODY, items: [{ product_id: aProduct, quantity: 1 }] });
    expect(same(text(orderB), bCustomer)).toBe(same(text(orderNone), NOBODY));
    const itemB = await callToolAs(co.a, "create_order", { customer_id: aCustomer, items: [{ product_id: bProduct, quantity: 1 }] });
    const itemNone = await callToolAs(co.a, "create_order", { customer_id: aCustomer, items: [{ product_id: NOBODY, quantity: 1 }] });
    expect(same(text(itemB), bProduct)).toBe(same(text(itemNone), NOBODY));
  });

  it("create_order as A writes only A's rows, and B's rows are untouched", async () => {
    const before = await truth("orders", co.b.orgId);
    const aCustomer = (await owner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [co.a.orgId])).rows[0].id;
    const aProduct = (await owner.query("SELECT min(product_id) AS id FROM products WHERE org_id = $1", [co.a.orgId])).rows[0].id;
    const result = await callToolAs(co.a, "create_order", { customer_id: aCustomer, items: [{ product_id: aProduct, quantity: 2 }] });
    expect(result.isError, text(result)).toBeFalsy();
    // B holds SO-9999, so a numbering query that forgot the company would have picked SO-10000.
    expect(result.structuredContent.order_id).not.toBe("SO-10000");
    const saved = await owner.query("SELECT org_id FROM orders WHERE order_id = $1", [result.structuredContent.order_id]);
    expect(saved.rows.map((r) => r.org_id)).toContain(co.a.orgId);
    expect(await truth("orders", co.b.orgId)).toBe(before);
  });
});
