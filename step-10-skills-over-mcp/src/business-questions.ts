import { z } from "zod";
import type { Db } from "./db";

/**
 * The ten business questions answer_business_question can answer.
 *
 * Each one is a fixed SQL statement written and reviewed here. The model only
 * picks a question by name and may pass a year and a row limit, which travel as
 * query parameters ($2, $3), never as SQL text. $1 is always the caller's
 * company, taken from the verified token, so every query reads one company.
 *
 * Money is PKR, rounded to 2 decimals. Counts and money are cast to numbers in
 * SQL so the tool returns JSON numbers, not strings.
 */

// Shared fragments, also used by list_orders (orders.ts) and get_sales_summary
// (sales-summary.ts), so every tool computes revenue the same way.

/** Revenue of a set of order lines: quantity times the price charged on that sale, in PKR. */
export const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";
/** Every order line with its order. The company is in both keys, so lines never join across companies. */
export const ORDER_LINES = "orders o JOIN order_items i USING (org_id, order_id)";

// The year filter. NULL means all years.
const IN_YEAR = "($2::int IS NULL OR extract(year FROM o.order_date)::int = $2::int)";

type Question = { title: string; description: string; usesLimit: boolean; sql: string };

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "Revenue, orders and items sold for each month.",
    usesLimit: false,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int                      AS orders,
             sum(i.quantity)::int                                 AS units,
             ${REVENUE}      AS revenue
      FROM ${ORDER_LINES}
      WHERE o.org_id = $1 AND ${IN_YEAR}
      GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "The best-selling products by revenue, with units sold.",
    usesLimit: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int                            AS units,
             ${REVENUE} AS revenue
      FROM order_items i
      JOIN orders o     USING (org_id, order_id)
      JOIN products p   USING (org_id, product_id)
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_YEAR}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product LIMIT $3`,
  },
  top_customers: {
    title: "Best customers by revenue",
    description: "The customers who spent the most, with their order count and city.",
    usesLimit: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int                  AS orders,
             ${REVENUE} AS revenue
      FROM customers cu
      JOIN orders o      USING (org_id, customer_id)
      JOIN order_items i USING (org_id, order_id)
      WHERE cu.org_id = $1 AND ${IN_YEAR}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer LIMIT $3`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Revenue and units for each product category, with its share of the total.",
    usesLimit: false,
    sql: `
      SELECT c.name AS category,
             sum(i.quantity)::int                            AS units,
             ${REVENUE} AS revenue,
             round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8
                                                             AS share_percent
      FROM order_items i
      JOIN orders o     USING (org_id, order_id)
      JOIN products p   USING (org_id, product_id)
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_YEAR}
      GROUP BY c.name ORDER BY revenue DESC`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "Revenue and number of customers in each city (each customer's current city).",
    usesLimit: false,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int              AS customers,
             ${REVENUE} AS revenue
      FROM customers cu
      JOIN orders o      USING (org_id, customer_id)
      JOIN order_items i USING (org_id, order_id)
      WHERE cu.org_id = $1 AND ${IN_YEAR}
      GROUP BY cu.city ORDER BY revenue DESC`,
  },
  average_order_value: {
    title: "Average order value",
    description: "Number of orders, total revenue and the average revenue per order.",
    usesLimit: false,
    sql: `
      SELECT count(*)::int                         AS orders,
             round(coalesce(sum(total), 0), 2)::float8 AS revenue,
             round(coalesce(avg(total), 0), 2)::float8 AS average_order_value
      FROM (SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
            FROM ${ORDER_LINES}
            WHERE o.org_id = $1 AND ${IN_YEAR}
            GROUP BY o.order_id) AS per_order`,
  },
  repeat_customers: {
    title: "How often customers order",
    description: "Each customer's number of orders and their first and last order dates, most orders first.",
    usesLimit: true,
    sql: `
      SELECT cu.name AS customer,
             count(*)::int                    AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM customers cu JOIN orders o USING (org_id, customer_id)
      WHERE cu.org_id = $1 AND ${IN_YEAR}
      GROUP BY cu.customer_id, cu.name
      ORDER BY orders DESC, customer LIMIT $3`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    description:
      "Products whose sale price changed over time: the lowest and highest price charged and today's list price.",
    usesLimit: false,
    sql: `
      SELECT p.name AS product,
             min(i.unit_price)::float8 AS lowest_price_charged,
             max(i.unit_price)::float8 AS highest_price_charged,
             p.list_price::float8      AS list_price_today
      FROM order_items i
      JOIN orders o   USING (org_id, order_id)
      JOIN products p USING (org_id, product_id)
      WHERE i.org_id = $1 AND ${IN_YEAR}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT i.unit_price) > 1
      ORDER BY product`,
  },
  slow_movers: {
    title: "Slowest-selling products",
    description: "Products with the fewest units sold, including products that never sold.",
    usesLimit: true,
    sql: `
      SELECT p.name AS product,
             coalesce(sum(i.quantity) FILTER (WHERE ${IN_YEAR}), 0)::int AS units,
             to_char(max(o.order_date) FILTER (WHERE ${IN_YEAR}), 'YYYY-MM-DD') AS last_sold
      FROM products p
      LEFT JOIN order_items i USING (org_id, product_id)
      LEFT JOIN orders o      ON o.org_id = i.org_id AND o.order_id = i.order_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name
      ORDER BY units, product LIMIT $3`,
  },
  inactive_customers: {
    title: "Customers who have gone quiet",
    description:
      "Customers with no order in the last 90 days before the company's most recent order, with their last order date.",
    usesLimit: true,
    sql: `
      WITH latest AS (
        SELECT max(o.order_date) AS day FROM orders o WHERE o.org_id = $1 AND ${IN_YEAR}
      )
      SELECT cu.name AS customer, cu.email,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
             ((SELECT day FROM latest) - max(o.order_date))::int AS days_since
      FROM customers cu JOIN orders o USING (org_id, customer_id)
      WHERE cu.org_id = $1 AND ${IN_YEAR}
      GROUP BY cu.customer_id, cu.name, cu.email
      HAVING max(o.order_date) < (SELECT day FROM latest) - 90
      ORDER BY last_order, customer LIMIT $3`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

const Cell = z.union([z.string(), z.number(), z.null()]);
export const AnswerSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  year: z.number().int().nullable(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), Cell)),
  row_count: z.number().int(),
});
export type Answer = z.infer<typeof AnswerSchema>;

export async function answerQuestion(
  db: Db,
  orgId: string,
  question: QuestionName,
  { year = null, limit = 5 }: { year?: number | null; limit?: number } = {},
): Promise<Answer> {
  const q: Question = QUESTIONS[question];
  // Postgres refuses an unused parameter's type guess, so pass $3 only to queries that use it.
  const params: unknown[] = q.usesLimit ? [orgId, year, limit] : [orgId, year];
  const result = await db.query(q.sql, params);
  return {
    question,
    title: q.title,
    year,
    columns: result.fields.map((f) => f.name),
    rows: result.rows as Answer["rows"],
    row_count: result.rowCount ?? result.rows.length,
  };
}

/** A compact plain-text table for the model to read; the full rows are in structuredContent. */
export function answerAsText(answer: Answer): string {
  const scope = answer.year === null ? "all years" : String(answer.year);
  if (answer.rows.length === 0) {
    return `${answer.title} (${scope}): no data. Your company has no matching sales${answer.year === null ? "" : " in that year"}.`;
  }
  const lines = answer.rows.map((row) => answer.columns.map((c) => String(row[c] ?? "")).join(" | "));
  return [`${answer.title} (${scope}, amounts in PKR):`, answer.columns.join(" | "), ...lines].join("\n");
}
