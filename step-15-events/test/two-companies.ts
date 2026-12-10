import type { Client } from "pg";
import { copyDemoData } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";

/**
 * Two companies for the data matrix and the query check, each with its own
 * copy of the demo data. B also gets rows nobody else has (marker names and an
 * order SO-9999), so a single leaked row of B's shows up in A's answers, and
 * B lacks A's first 100 orders, so even its totals differ from A's.
 */
export const MARKERS = ["ZZ Rival Marker Traders", "zz-marker@rival.test", "ZZ Marker Widget", "SO-9999", "ZZ marker rule"];

export type TwoCompanies = { a: TenantContext; b: TenantContext };

export async function makeTwoCompanies(owner: Client): Promise<TwoCompanies> {
  const id = crypto.randomUUID().slice(0, 8);
  const a: TenantContext = { userId: `u_a_${id}`, orgId: `org_a_${id}`, role: "member", tier: "shared", requestId: "req_test" };
  const b: TenantContext = { userId: `u_b_${id}`, orgId: `org_b_${id}`, role: "admin", tier: "shared", requestId: "req_test" };
  await copyDemoData(owner, a.orgId);
  await copyDemoData(owner, b.orgId);
  // The local owner is a superuser, so these writes don't need a company set.
  await owner.query("DELETE FROM orders WHERE org_id = $1 AND order_id < 'SO-1100'", [b.orgId]);
  await owner.query(
    `UPDATE customers SET name = $2, email = $3
      WHERE org_id = $1 AND customer_id = (SELECT min(customer_id) FROM customers WHERE org_id = $1)`,
    [b.orgId, MARKERS[0], MARKERS[1]],
  );
  await owner.query(
    "UPDATE products SET name = $2 WHERE org_id = $1 AND product_id = (SELECT min(product_id) FROM products WHERE org_id = $1)",
    [b.orgId, MARKERS[2]],
  );
  await owner.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     SELECT $1, $2, min(customer_id), '2025-12-31' FROM customers WHERE org_id = $1`,
    [b.orgId, MARKERS[3]],
  );
  await owner.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, min(product_id), 999, 12345 FROM products WHERE org_id = $1`,
    [b.orgId, MARKERS[3]],
  );
  // Both companies got the demo company's policies with the copy. B's first
  // discount rule gets a marker, so a leaked passage of B's shows up too.
  await owner.query(
    "UPDATE policy_passages SET content = $2 || ': ' || content WHERE org_id = $1 AND document_id = 'discounts' AND line = 1",
    [b.orgId, MARKERS[4]],
  );
  return { a, b };
}

/** Business tables, with whether the connector may write them. */
export const TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "staging.flat_sales", "staging.order_lines_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf",
  "public.policy_documents", "public.policy_passages",
];
