import type { ClientBase } from "pg";

/**
 * Copies the demo company's sales data into another company, so a newly
 * signed-in account has data to ask about. Used by scripts/seed-org.ts and by
 * the tests; no tool calls it, because the server only reads.
 *
 * The copy matches rows by their natural keys (category name, customer email,
 * product name, order id), so the new company gets its own generated ids and
 * every foreign key stays inside that company. The original flat sheet is
 * copied as well. It is safe to run twice: rows that already exist are skipped.
 */

/** The company that owns the sample data loaded by migration 0004. */
export const DEMO_ORG_ID = "org_demo_stockroom";

/** Better Auth ids are URL-safe; refuse anything else before it reaches SQL. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SeedResult = {
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
  flatSheetRows: number;
};

export async function copyDemoData(client: ClientBase, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error("That doesn't look like a company id from Better Auth.");
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; pick your own company.");

  const run = async (sql: string) => (await client.query(sql, [DEMO_ORG_ID, orgId])).rowCount ?? 0;

  await client.query("BEGIN");
  try {
    const result: SeedResult = {
      categories: await run(`
        INSERT INTO categories (org_id, name)
        SELECT $2, name FROM categories WHERE org_id = $1
        ORDER BY category_id
        ON CONFLICT (org_id, name) DO NOTHING`),
      customers: await run(`
        INSERT INTO customers (org_id, name, email, city)
        SELECT $2, name, email, city FROM customers WHERE org_id = $1
        ORDER BY customer_id
        ON CONFLICT (org_id, email) DO NOTHING`),
      products: await run(`
        INSERT INTO products (org_id, category_id, name, list_price)
        SELECT $2, mine.category_id, p.name, p.list_price
        FROM products p
        JOIN categories demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
        JOIN categories mine ON mine.org_id = $2 AND mine.name = demo.name
        WHERE p.org_id = $1
        ORDER BY p.product_id
        ON CONFLICT (org_id, name) DO NOTHING`),
      orders: await run(`
        INSERT INTO orders (org_id, order_id, customer_id, order_date)
        SELECT $2, o.order_id, mine.customer_id, o.order_date
        FROM orders o
        JOIN customers demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
        JOIN customers mine ON mine.org_id = $2 AND mine.email = demo.email
        WHERE o.org_id = $1
        ON CONFLICT (org_id, order_id) DO NOTHING`),
      orderItems: await run(`
        INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
        SELECT $2, i.order_id, mine.product_id, i.quantity, i.unit_price
        FROM order_items i
        JOIN products demo ON demo.org_id = i.org_id AND demo.product_id = i.product_id
        JOIN products mine ON mine.org_id = $2 AND mine.name = demo.name
        WHERE i.org_id = $1
        ON CONFLICT (org_id, order_id, product_id) DO NOTHING`),
      // The original flat sheet too, so compare_designs has something to compare.
      flatSheetRows: await run(`
        INSERT INTO staging.flat_sales
          (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity)
        SELECT row_no, $2, order_id, order_date, customer_name, customer_email, customer_city,
               product_name, category, unit_price, quantity
        FROM staging.flat_sales WHERE org_id = $1
        ON CONFLICT (org_id, row_no) DO NOTHING`),
    };
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
