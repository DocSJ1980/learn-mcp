import { z } from "zod";
import type { Db } from "./db";

/**
 * create_order: records one sale, its order and every order line, all or nothing.
 *
 * Everything runs in ONE transaction (the caller opens it with forTenant's
 * readOnly: false), so a failure at any step rolls back the whole order: there
 * is never an order without its lines, or lines without their order.
 *
 * The model chooses only the customer, the date and the products with their
 * quantities. Everything else comes from the database or the server:
 * - the order id, the company's next SO-number, so the model can't pick an id
 *   that collides with or overwrites another order;
 * - the price, copied from products.list_price into order_items.unit_price at
 *   the moment of sale, as designed in step 5: a later price change must not
 *   rewrite what this customer was charged;
 * - the company, from the verified token, never from the input.
 */

export const MAX_LINES = 20;
export const MAX_QUANTITY = 1_000;
const MAX_ID = 2_147_483_647; // the largest Postgres integer

const Id = z.number().int().min(1).max(MAX_ID);

// Strict objects: an unknown field (say, a unit_price the model made up) is
// refused instead of silently ignored, so the model learns prices are not its to set.
export const CreateOrderInput = z.strictObject({
  customer_id: Id.describe("The customer who placed the order. Find ids with get_sales_summary (group_by customer) or list_orders."),
  order_date: z.iso
    .date()
    .optional()
    .describe("The day of the sale, YYYY-MM-DD. Leave it out for today (Pakistan time). It can't be in the future."),
  items: z
    .array(
      z.strictObject({
        product_id: Id.describe("A product the customer bought. Find ids with get_sales_summary (group_by product)."),
        quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`Units of that product, 1 to ${MAX_QUANTITY}.`),
      }),
    )
    .min(1)
    .max(MAX_LINES)
    .describe(`The products on the order, 1 to ${MAX_LINES}, each product once. Prices are taken from the catalog; don't send them.`),
});
export type CreateOrderArgs = z.infer<typeof CreateOrderInput>;

export const OrderLine = z.object({
  product_id: z.number().int(),
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number(),
  line_total: z.number(),
});

export const CreatedOrder = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.number().int(),
  customer: z.string(),
  lines: z.array(OrderLine),
  units: z.number().int(),
  total: z.number(),
});
export type CreatedOrder = z.infer<typeof CreatedOrder>;

/**
 * A mistake in the request that the model can fix and retry. Its message says
 * what was wrong and how to fix it. Thrown inside the transaction, so nothing
 * is saved. The wording never depends on whether an id exists in another
 * company: "no customer #7 in your company" is the same either way.
 */
export class OrderInputError extends Error {}

/** Today's date in Pakistan, where Stockroom's customers trade, as YYYY-MM-DD. */
export function todayInPakistan(now = new Date()): string {
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(now);
}

/** Checks that need no database. Returns the order date to use. */
export function checkOrderInput(args: CreateOrderArgs, today = todayInPakistan()): string {
  const seen = new Set<number>();
  const repeated = new Set<number>();
  for (const { product_id } of args.items) (seen.has(product_id) ? repeated : seen).add(product_id);
  if (repeated.size) {
    throw new OrderInputError(
      `Product ${[...repeated].map((id) => `#${id}`).join(", ")} appears more than once. List each product once and add up its quantity, then try again.`,
    );
  }
  const date = args.order_date ?? today;
  if (date > today) throw new OrderInputError(`The order date ${date} is in the future (today is ${today}). Use today or an earlier date.`);
  if (date < "2000-01-01") throw new OrderInputError(`The order date ${date} is too far in the past. Use a date from 2000 on.`);
  return date;
}

// Any fixed number works: it only has to be the same for every create_order.
// Combined with the company, it gives each company its own numbering lock.
const NUMBERING_LOCK = 6_062_026;

export async function createOrder(db: Db, orgId: string, args: CreateOrderArgs, orderDate: string): Promise<CreatedOrder> {
  const productIds = args.items.map((i) => i.product_id);
  const quantities = args.items.map((i) => i.quantity);

  // 1. The customer must be one of this company's.
  const customer = await db.query<{ name: string }>(
    "SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2",
    [orgId, args.customer_id],
  );
  if (customer.rowCount === 0) {
    throw new OrderInputError(
      `No customer #${args.customer_id} in your company. Nothing was saved. Find the right id with get_sales_summary (group_by customer), then try again.`,
    );
  }

  // 2. Every product must be one of this company's. FOR SHARE holds each product
  //    row until COMMIT, so its price can't change between reading it here and
  //    copying it below.
  const products = await db.query<{ product_id: number }>(
    "SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY($2::int[]) FOR SHARE",
    [orgId, productIds],
  );
  const found = new Set(products.rows.map((p) => p.product_id));
  const missing = productIds.filter((id) => !found.has(id));
  if (missing.length) {
    throw new OrderInputError(
      `No product ${missing.map((id) => `#${id}`).join(", ")} in your company. Nothing was saved. Find product ids with get_sales_summary (group_by product), then try again.`,
    );
  }

  // 3. The next order number. Two orders created at the same moment would both
  //    read the same max, so take a lock for this company first; the second
  //    waits until the first commits, then reads the new max. The lock ends with
  //    the transaction (xact), so it can't outlive this call on a pooled connection.
  await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [NUMBERING_LOCK, orgId]);
  const next = await db.query<{ order_id: string }>(
    `SELECT 'SO-' || (coalesce(max(substring(order_id FROM '^SO-([0-9]+)$')::int), 1000) + 1) AS order_id
       FROM orders WHERE org_id = $1 AND order_id ~ '^SO-[0-9]+$'`,
    [orgId],
  );
  const orderId = next.rows[0]!.order_id;

  // 4. The order, then its lines. unit_price is the product's list price right
  //    now, copied in SQL, so the model never supplies a price.
  await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)", [
    orgId,
    orderId,
    args.customer_id,
    orderDate,
  ]);
  const lines = await db.query<z.infer<typeof OrderLine>>(
    `WITH wanted AS (
       SELECT * FROM unnest($3::int[], $4::int[]) WITH ORDINALITY AS w(product_id, quantity, position)
     ), inserted AS (
       INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, p.product_id, w.quantity, p.list_price
         FROM wanted w JOIN products p ON p.org_id = $1 AND p.product_id = w.product_id
       RETURNING product_id, quantity, unit_price
     )
     SELECT i.product_id, p.name AS product, i.quantity,
            i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
       FROM inserted i
       JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
       JOIN wanted w   ON w.product_id = i.product_id
      ORDER BY w.position`,
    [orgId, orderId, productIds, quantities],
  );
  if (lines.rowCount !== args.items.length) {
    // Can't happen after step 2, but if it ever did, the throw rolls back the order too.
    throw new Error("Not every order line was saved.");
  }

  const total = Math.round(lines.rows.reduce((n, l) => n + l.line_total * 100, 0)) / 100;
  return {
    order_id: orderId,
    order_date: orderDate,
    customer_id: args.customer_id,
    customer: customer.rows[0]!.name,
    lines: lines.rows,
    units: quantities.reduce((n, q) => n + q, 0),
    total,
  };
}

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export function createdOrderAsText(o: CreatedOrder): string {
  return [
    `Saved order ${o.order_id} for ${o.customer} (#${o.customer_id}) on ${o.order_date}:`,
    ...o.lines.map((l) => `- ${l.product} (#${l.product_id}) × ${l.quantity} at ${pkr(l.unit_price)} = ${pkr(l.line_total)}`),
    `Total: ${o.units} units, ${pkr(o.total)}. Prices are today's catalog prices, kept on the order.`,
  ].join("\n");
}
