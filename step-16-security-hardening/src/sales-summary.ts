import { z } from "zod";
import { ORDER_LINES, REVENUE } from "./business-questions";
import type { Db } from "./db";

/**
 * get_sales_summary: totals for a date range, grouped by month, product or
 * customer, in a few rows rather than every order.
 *
 * It is the same arithmetic as answer_business_question's monthly_revenue,
 * top_products and top_customers (REVENUE and ORDER_LINES are shared with
 * business-questions.ts), but over any date range instead of one calendar year,
 * with the grand total, and with the rows that didn't fit folded into one
 * "everything else" line. So the model always sees the whole range's total,
 * however many months, products or customers there are.
 */

import { GROUPS, type Group } from "./sales-schemas";
export { GROUPS, type Group };
export const MAX_GROUPS = 24;

// Step 16: an explicit length too, so every input in tools/list is bounded (test/input-schemas.test.ts).
const isoDate = z.iso.date().max(10);

export const SalesSummaryInput = z.strictObject({
  group_by: z.enum(GROUPS).describe("month: one row per month. product: best-selling products first. customer: biggest customers first."),
  from: isoDate.optional().describe("Only sales on or after this date, YYYY-MM-DD. Leave it out to start at the first sale."),
  to: isoDate.optional().describe("Only sales on or before this date, YYYY-MM-DD. Leave it out to end at the latest sale."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_GROUPS)
    .default(12)
    .describe(`How many rows to show, 1 to ${MAX_GROUPS}. Default 12. For months, the latest ones; the rest are added up in "others".`),
});
export type SalesSummaryArgs = z.infer<typeof SalesSummaryInput>;

export { SalesSummary, SummaryRow } from "./sales-schemas";
import { SalesSummary, SummaryRow, Totals } from "./sales-schemas";

// $1 company, $2 from, $3 to.
const IN_RANGE = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)`;

// One fixed statement per grouping, chosen by the enum: the model never sends SQL.
// Each returns every group in the range, in display order; the code keeps the
// first `limit` and adds up the rest. A company has at most a few hundred
// products or customers, so that is cheaper than a second query.
const GROUP_SQL: Record<Group, string> = {
  month: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS label, NULL::int AS id,
           count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
    FROM ${ORDER_LINES}
    WHERE ${IN_RANGE}
    GROUP BY 1 ORDER BY 1 DESC`,
  product: `
    SELECT p.name AS label, p.product_id AS id,
           count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
    FROM ${ORDER_LINES}
    JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE ${IN_RANGE}
    GROUP BY p.product_id, p.name ORDER BY revenue DESC, label`,
  customer: `
    SELECT cu.name AS label, cu.customer_id AS id,
           count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
    FROM ${ORDER_LINES}
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE ${IN_RANGE}
    GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC, label`,
};

const TOTAL_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(${REVENUE}, 0)::float8 AS revenue
  FROM ${ORDER_LINES}
  WHERE ${IN_RANGE}`;

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function salesSummary(db: Db, orgId: string, args: SalesSummaryArgs): Promise<SalesSummary> {
  const params = [orgId, args.from ?? null, args.to ?? null];
  const groups = await db.query<z.infer<typeof SummaryRow>>(GROUP_SQL[args.group_by], params);
  const totals = await db.query<z.infer<typeof Totals>>(TOTAL_SQL, params);
  const total = totals.rows[0] ?? { orders: 0, units: 0, revenue: 0 };

  const shown = groups.rows.slice(0, args.limit);
  const rest = groups.rows.slice(args.limit);
  // Months are fetched newest first so the limit keeps the latest; show them in calendar order.
  const rows = args.group_by === "month" ? shown.reverse() : shown;

  const others = rest.length
    ? {
        groups: rest.length,
        units: rest.reduce((n, r) => n + r.units, 0),
        revenue: round2(rest.reduce((n, r) => n + r.revenue, 0)),
      }
    : null;

  return { group_by: args.group_by, from: params[1] as string | null, to: params[2] as string | null, rows, others, total };
}

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export function summaryAsText(s: SalesSummary): string {
  const range = s.from || s.to ? `${s.from ?? "first sale"} to ${s.to ?? "latest sale"}` : "all dates";
  if (s.total.orders === 0) return `No sales in your company for ${range}.`;
  const label = (r: SalesSummary["rows"][number]) => (r.id === null ? r.label : `${r.label} (#${r.id})`);
  const lines = s.rows.map((r) => `${label(r)} · ${r.orders} orders · ${r.units} units · ${pkr(r.revenue)}`);
  if (s.others) lines.push(`Others (${s.others.groups} more ${s.group_by}s) · ${s.others.units} units · ${pkr(s.others.revenue)}`);
  return [
    `Sales by ${s.group_by}, ${range}:`,
    ...lines,
    `Total · ${s.total.orders} orders · ${s.total.units} units · ${pkr(s.total.revenue)}`,
  ].join("\n");
}

/**
 * The text answer when the host shows the sales chart (step 9): the totals and
 * the extremes, enough to comment on the chart, without the full row list the
 * model would otherwise redraw as a table.
 */
export function summaryOnScreenText(s: SalesSummary): string {
  if (s.total.orders === 0 || s.rows.length === 0) return summaryAsText(s);
  const range = s.from || s.to ? `${s.from ?? "first sale"} to ${s.to ?? "latest sale"}` : "all dates";
  const byRevenue = [...s.rows].sort((a, b) => b.revenue - a.revenue);
  const top = byRevenue[0]!;
  const bottom = byRevenue.at(-1)!;
  return [
    `The sales chart is on screen: revenue by ${s.group_by}, ${range}, ${s.rows.length} bars${s.others ? ` plus ${s.others.groups} more in "others"` : ""}.`,
    `Total · ${s.total.orders} orders · ${s.total.units} units · ${pkr(s.total.revenue)}. ` +
      `Highest: ${top.label} (${pkr(top.revenue)}). Lowest shown: ${bottom.label} (${pkr(bottom.revenue)}).`,
    ...(s.group_by === "month" ? [] : [`Ids (for list_orders filters): ${s.rows.map((r) => `${r.label} #${r.id}`).join(", ")}.`]),
    "The user can see every bar and switch the grouping with the chart's buttons. Don't repeat the figures as a " +
      "table or list: give a short reading of the chart (the trend, the highs and lows) in a few sentences.",
  ].join("\n");
}
