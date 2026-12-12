import { createHash } from "node:crypto";
import { z } from "zod";
import { ORDER_LINES, REVENUE } from "./business-questions";
import type { Db } from "./db";

/**
 * list_orders: one page of the company's orders, newest first, with optional
 * filters, and a cursor for the next page.
 *
 * Why a cursor and not page numbers: OFFSET makes Postgres read and throw away
 * every earlier row, and a new order arriving between two calls shifts every
 * page by one, so the model sees an order twice or misses one. A keyset cursor
 * says "continue after (order_date, order_id) X", which is stable and uses the
 * primary key. Order ids are unique per company, so (order_date, order_id) is a
 * total order and no row is ever skipped or repeated.
 *
 * The cursor is opaque to the model: base64url JSON holding the last row's
 * date and id plus a fingerprint of the filters, so a cursor can only continue
 * the listing it came from. It holds no company: the company always comes from
 * the token, so another company's cursor would only say where to start reading
 * the caller's own orders.
 */

export const MAX_PAGE = 50;

// Step 16: an explicit length too, so every input in tools/list is bounded (test/input-schemas.test.ts).
const isoDate = z.iso.date().max(10);

export const ListOrdersInput = z.strictObject({
  from: isoDate.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
  to: isoDate.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
  customer_id: z
    .number()
    .int()
    .min(1)
    .max(2_147_483_647)
    .optional()
    .describe("Only this customer's orders. Ids come from look_up_ids or an earlier list_orders page."),
  product_id: z
    .number()
    .int()
    .min(1)
    .max(2_147_483_647)
    .optional()
    .describe("Only orders that include this product. Ids come from look_up_ids."),
  limit: z.number().int().min(1).max(MAX_PAGE).default(20).describe(`Orders per page, 1 to ${MAX_PAGE}. Default 20.`),
  cursor: z
    .string()
    .max(300)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional()
    .describe("next_cursor from the previous page, with the same filters. Leave it out for the first page."),
});
export type ListOrdersArgs = z.infer<typeof ListOrdersInput>;

// The result schemas live in sales-schemas.ts, which the widgets import too.
export { OrderRow, OrdersPage } from "./sales-schemas";
import { OrderRow, OrdersPage } from "./sales-schemas";

/** Thrown for a cursor that is damaged or belongs to other filters. The tool turns it into a recoverable error. */
export class BadCursorError extends Error {}

type Filters = OrdersPage["filters"];
const CursorBody = z.object({ d: isoDate, id: z.string().min(1).max(100), f: z.string().length(16) });

function fingerprint(filters: Filters): string {
  return createHash("sha256").update(JSON.stringify(filters)).digest("hex").slice(0, 16);
}

function encodeCursor(row: { order_date: string; order_id: string }, filters: Filters): string {
  return Buffer.from(JSON.stringify({ d: row.order_date, id: row.order_id, f: fingerprint(filters) })).toString("base64url");
}

function decodeCursor(cursor: string, filters: Filters): { d: string; id: string } {
  let body;
  try {
    body = CursorBody.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new BadCursorError("That cursor is damaged. Start again without a cursor to get the first page.");
  }
  if (body.f !== fingerprint(filters)) {
    throw new BadCursorError(
      "That cursor belongs to a listing with different filters. Repeat the call with the same filters as the page it came from, or start again without a cursor.",
    );
  }
  return body;
}

// $1 company, $2 from, $3 to, $4 customer, $5 product. Every filter is a
// parameter; NULL means "no filter". The company is $1 here as well as in the
// row-level security policy (prompt 6), so it is in every query twice.
const MATCHING = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::int  IS NULL OR o.customer_id = $4::int)
  AND ($5::int  IS NULL OR EXISTS (
        SELECT 1 FROM order_items f
        WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::int))`;

// $6/$7 the cursor (date, id) to continue after, $8 the page size plus one
// (the extra row only says whether there is another page).
const PAGE_SQL = `
  WITH page AS (
    SELECT o.org_id, o.order_id, o.order_date, o.customer_id
    FROM orders o
    WHERE ${MATCHING}
      AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $8
  )
  SELECT o.order_id,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         o.customer_id, cu.name AS customer, cu.city,
         count(*)::int        AS items,
         sum(i.quantity)::int AS units,
         ${REVENUE}           AS total
  FROM page o
  JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  GROUP BY o.order_id, o.order_date, o.customer_id, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC`;

const COUNT_SQL = `SELECT count(*)::int AS n FROM orders o WHERE ${MATCHING}`;

export async function listOrders(db: Db, orgId: string, args: ListOrdersArgs): Promise<OrdersPage> {
  const filters: Filters = {
    from: args.from ?? null,
    to: args.to ?? null,
    customer_id: args.customer_id ?? null,
    product_id: args.product_id ?? null,
  };
  const after = args.cursor ? decodeCursor(args.cursor, filters) : null;
  const params = [orgId, filters.from, filters.to, filters.customer_id, filters.product_id];

  const page = await db.query<z.infer<typeof OrderRow>>(PAGE_SQL, [...params, after?.d ?? null, after?.id ?? null, args.limit + 1]);
  const count = await db.query<{ n: number }>(COUNT_SQL, params);

  const hasMore = page.rows.length > args.limit;
  const orders = page.rows.slice(0, args.limit);
  const last = orders.at(-1);
  return {
    orders,
    total_matching: count.rows[0]?.n ?? 0,
    next_cursor: hasMore && last ? encodeCursor(last, filters) : null,
    filters,
  };
}

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** One short line per order; the full rows are in structuredContent. */
export function ordersAsText(page: OrdersPage): string {
  if (page.orders.length === 0) {
    return page.total_matching === 0
      ? "No orders match those filters in your company."
      : "No more orders: that was the last page.";
  }
  const lines = page.orders.map(
    (o) => `${o.order_id} · ${o.order_date} · ${o.customer} (#${o.customer_id}, ${o.city}) · ${o.items} item${o.items === 1 ? "" : "s"}, ${o.units} units · ${pkr(o.total)}`,
  );
  const more = page.next_cursor
    ? `More orders match. To see them, call list_orders again with the same filters and cursor "${page.next_cursor}".`
    : "That is the last page.";
  return [`${page.orders.length} of ${page.total_matching} matching orders, newest first:`, ...lines, more].join("\n");
}

/**
 * The text answer when the host shows the orders table (step 9). The rows are
 * on screen, in structuredContent, so the model gets a short summary instead
 * of every row; otherwise it tends to draw the same table again in its reply.
 */
export function ordersOnScreenText(page: OrdersPage): string {
  if (page.orders.length === 0) return ordersAsText(page);
  const first = page.orders[0]!;
  const last = page.orders.at(-1)!;
  const sum = page.orders.reduce((total, o) => total + o.total, 0);
  return [
    `The orders table is on screen: ${page.orders.length} of ${page.total_matching} matching orders, ` +
      `${first.order_date} back to ${last.order_date} (${first.order_id} to ${last.order_id}), ${pkr(sum)} in all on this page.`,
    "The user can see every row and page through them with the table's buttons. Don't list the orders again: " +
      "reply in a sentence or two. For totals or comparisons, use get_sales_summary.",
    page.next_cursor ? `If you need the next page yourself: list_orders with the same filters and cursor "${page.next_cursor}".` : "That is the last page.",
  ].join("\n");
}
