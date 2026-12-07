import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { copyDemoData, DEMO_ORG_ID } from "../src/demo-seed";

/**
 * The normalized schema, on this run's own database, which global-setup built
 * with the real migrations 0001 to 0004. Each test that writes uses its own
 * company id, so tests never see each other's rows.
 */
let client: Client;
beforeAll(async () => {
  client = createClient(env.TEST_OWNER_DATABASE_URL);
  await client.connect();
});
afterAll(() => client.end());

const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await client.query(sql, params)).rows[0] as T;
const newOrg = () => `org_test_${crypto.randomUUID().slice(0, 8)}`;

/** Expects a statement to fail with this SQLSTATE, inside a rolled-back savepoint. */
async function expectRefused(sql: string, params: unknown[], code: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await expect(client.query(sql, params)).rejects.toMatchObject({ code });
  } finally {
    await client.query("ROLLBACK");
  }
}

describe("normalizing loses nothing", () => {
  it("keeps every order line and every rupee of revenue from the 1NF table", async () => {
    const totals = await one<{ lines_1nf: string; lines: string; rev_1nf: string; rev: string }>(`
      SELECT (SELECT count(*) FROM staging.order_lines_1nf) AS lines_1nf,
             (SELECT count(*) FROM order_items WHERE org_id = $1) AS lines,
             (SELECT sum(unit_price * quantity) FROM staging.order_lines_1nf) AS rev_1nf,
             (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = $1) AS rev`, [DEMO_ORG_ID]);
    expect(totals.lines).toBe(totals.lines_1nf);
    expect(totals.rev).toBe(totals.rev_1nf);
  });

  it("splits the multi-product cells into one line each", async () => {
    const lines = await one<{ n: string }>(`SELECT count(*) AS n FROM order_items WHERE org_id = $1 AND order_id = 'SO-1301'`, [
      DEMO_ORG_ID,
    ]);
    expect(lines.n).toBe("3");
  });

  it("stores each customer once, with one city", async () => {
    const rows = await client.query(`SELECT city FROM customers WHERE org_id = $1 AND email = 'orders@alnoor-mart.example'`, [
      DEMO_ORG_ID,
    ]);
    expect(rows.rows).toEqual([{ city: "Islamabad" }]);
  });

  it("keeps the price each sale was made at, while the catalog shows today's price", async () => {
    const oil = await one<{ list_price: string; before_july: string[]; after_july: string[] }>(`
      SELECT p.list_price,
             array_agg(DISTINCT i.unit_price::text) FILTER (WHERE o.order_date <  '2025-07-01') AS before_july,
             array_agg(DISTINCT i.unit_price::text) FILTER (WHERE o.order_date >= '2025-07-01') AS after_july
      FROM products p
      JOIN order_items i USING (org_id, product_id)
      JOIN orders o USING (org_id, order_id)
      WHERE p.org_id = $1 AND p.name = 'Cooking Oil 1L'
      GROUP BY p.list_price`, [DEMO_ORG_ID]);
    expect(oil).toEqual({ list_price: "680.00", before_july: ["620.00"], after_july: ["680.00"] });
  });
});

describe("constraints", () => {
  it("refuses a zero or negative quantity and price (CHECK)", async () => {
    const item = await one<{ order_id: string; product_id: number }>(
      "SELECT order_id, product_id FROM order_items WHERE org_id = $1 LIMIT 1", [DEMO_ORG_ID]);
    await expectRefused("UPDATE order_items SET quantity = 0 WHERE org_id = $1 AND order_id = $2 AND product_id = $3",
      [DEMO_ORG_ID, item.order_id, item.product_id], "23514");
    await expectRefused("UPDATE products SET list_price = -1 WHERE org_id = $1 AND product_id = $2",
      [DEMO_ORG_ID, item.product_id], "23514");
  });

  it("refuses a second customer with the same email in one company (UNIQUE)", async () => {
    await expectRefused("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'orders@alnoor-mart.example', 'Lahore')",
      [DEMO_ORG_ID], "23505");
  });

  it("refuses a missing customer on an order (NOT NULL)", async () => {
    await expectRefused("INSERT INTO orders (org_id, order_id, order_date) VALUES ($1, 'SO-X1', '2025-01-01')", [DEMO_ORG_ID], "23502");
  });

  it("refuses an order for a customer that doesn't exist (FOREIGN KEY)", async () => {
    await expectRefused("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-X2', -1, '2025-01-01')",
      [DEMO_ORG_ID], "23503");
  });
});

describe("tenant isolation in the keys", () => {
  it("refuses an order item that points at another company's order or product", async () => {
    const other = newOrg();
    await copyDemoData(client, other);
    // The demo company's product id, used in the other company's row.
    const demoProduct = await one<{ product_id: number }>(
      "SELECT product_id FROM products WHERE org_id = $1 AND name = 'Saffron 1g'", [DEMO_ORG_ID]);
    const mineProduct = await one<{ product_id: number }>(
      "SELECT product_id FROM products WHERE org_id = $1 AND name = 'Saffron 1g'", [other]);
    expect(mineProduct.product_id).not.toBe(demoProduct.product_id);

    // (other, SO-1000, demo's product id): no product (other, that id) exists.
    await expectRefused("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-1000', $2, 1, 950)",
      [other, demoProduct.product_id], "23503");
    // An item for an order only the other company has.
    await client.query("BEGIN");
    await client.query("DELETE FROM orders WHERE org_id = $1 AND order_id = 'SO-1303'", [other]);
    await expect(
      client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'SO-1303', $2, 1, 950)",
        [other, mineProduct.product_id]),
    ).rejects.toMatchObject({ code: "23503" }); // the demo company's SO-1303 doesn't count
    await client.query("ROLLBACK");
  });
});

describe("copyDemoData", () => {
  it("gives a new company its own full copy, with its own ids", async () => {
    const org = newOrg();
    const copied = await copyDemoData(client, org);
    const demo = await one<{ c: string; cu: string; p: string; o: string; i: string; pd: string; pp: string }>(`
      SELECT (SELECT count(*) FROM categories  WHERE org_id = $1) AS c,
             (SELECT count(*) FROM customers   WHERE org_id = $1) AS cu,
             (SELECT count(*) FROM products    WHERE org_id = $1) AS p,
             (SELECT count(*) FROM orders      WHERE org_id = $1) AS o,
             (SELECT count(*) FROM order_items WHERE org_id = $1) AS i,
             (SELECT count(*) FROM policy_documents WHERE org_id = $1) AS pd,
             (SELECT count(*) FROM policy_passages  WHERE org_id = $1) AS pp`, [DEMO_ORG_ID]);
    expect(copied).toEqual({
      categories: Number(demo.c), customers: Number(demo.cu), products: Number(demo.p),
      orders: Number(demo.o), orderItems: Number(demo.i), flatSheetRows: 604,
      policyDocuments: Number(demo.pd), policyPassages: Number(demo.pp),
    });
    // Product descriptions (step 8) come with the copy.
    const described = await one<{ n: string }>("SELECT count(description) AS n FROM products WHERE org_id = $1", [org]);
    expect(Number(described.n)).toBe(Number(demo.p));
    const revenue = await client.query(
      "SELECT org_id, sum(unit_price * quantity) AS rev FROM order_items WHERE org_id IN ($1, $2) GROUP BY org_id", [DEMO_ORG_ID, org]);
    expect(new Set(revenue.rows.map((r) => r.rev)).size).toBe(1);
  });

  it("can run twice without duplicating anything", async () => {
    const org = newOrg();
    await copyDemoData(client, org);
    const again = await copyDemoData(client, org);
    expect(again).toEqual({ categories: 0, customers: 0, products: 0, orders: 0, orderItems: 0, flatSheetRows: 0, policyDocuments: 0, policyPassages: 0 });
  });

  it("refuses the demo company itself and ids that aren't Better Auth ids", async () => {
    await expect(copyDemoData(client, DEMO_ORG_ID)).rejects.toThrow(/demo company itself/);
    await expect(copyDemoData(client, "x'; DROP TABLE orders; --")).rejects.toThrow(/company id/);
  });
});
