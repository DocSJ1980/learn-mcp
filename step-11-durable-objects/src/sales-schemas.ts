import { z } from "zod";

/**
 * The shapes of the sales tools' results, in one place.
 *
 * The tools return them as structuredContent, and the MCP Apps widgets
 * (widgets/*.tsx) read the same results back and check them with the same
 * schemas, so a change to a result can't drift away from the screen that shows
 * it. This file imports only zod, because esbuild bundles it into browser code
 * too: no database, no Node.js modules.
 */

export const GROUPS = ["month", "product", "customer"] as const;
export type Group = (typeof GROUPS)[number];

export const OrderRow = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.number().int(),
  customer: z.string(),
  city: z.string(),
  items: z.number().int(),
  units: z.number().int(),
  total: z.number(),
});

export const OrdersPage = z.object({
  orders: z.array(OrderRow),
  /** How many orders match the filters in all, across every page. */
  total_matching: z.number().int(),
  /** Pass this back as `cursor` for the next page; null on the last page. */
  next_cursor: z.string().nullable(),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer_id: z.number().int().nullable(),
    product_id: z.number().int().nullable(),
  }),
});
export type OrdersPage = z.infer<typeof OrdersPage>;

export const Totals = z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() });

export const SummaryRow = Totals.extend({
  /** The month (YYYY-MM), or the product's or customer's name. */
  label: z.string(),
  /** The product's or customer's id, for list_orders filters; null for months. */
  id: z.number().int().nullable(),
});

export const SalesSummary = z.object({
  group_by: z.enum(GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  rows: z.array(SummaryRow),
  /**
   * Everything in the range that isn't in `rows`; null when every group is shown.
   * No order count: one order can hold several products, so adding up the
   * product groups' order counts would count it more than once.
   */
  others: z.object({ groups: z.number().int(), units: z.number().int(), revenue: z.number() }).nullable(),
  /** The whole range. Orders are counted once each, even when an order spans several products. */
  total: Totals,
});
export type SalesSummary = z.infer<typeof SalesSummary>;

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

/** What the order form offers: this company's customers and products, capped so the result stays small. */
export const OrderFormOptions = z.object({
  customers: z.array(z.object({ customer_id: z.number().int(), name: z.string(), city: z.string() })),
  products: z.array(z.object({ product_id: z.number().int(), name: z.string(), list_price: z.number() })),
  /** true when there were more than the cap; the user can still type a customer's or product's name to the model. */
  truncated: z.boolean(),
  /** The most lines one order may have (create_order's limit). */
  max_lines: z.number().int(),
  /** The most units of one product on one line. */
  max_quantity: z.number().int(),
});
export type OrderFormOptions = z.infer<typeof OrderFormOptions>;

/** look_up_ids: customers and products whose name (or product code) contains the words given. */
export const LookUpIdsResult = z.object({
  customers: z.array(z.object({ customer_id: z.number().int(), name: z.string(), city: z.string() })),
  products: z.array(z.object({ product_id: z.number().int(), name: z.string(), sku: z.string().nullable(), list_price: z.number() })),
});
export type LookUpIdsResult = z.infer<typeof LookUpIdsResult>;
