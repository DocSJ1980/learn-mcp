import { z } from "zod";
import type { Db } from "./db";

/**
 * compare_designs: the same question asked of the flat spreadsheet
 * (staging.flat_sales) and of the normalized tables, for the caller's company.
 *
 * The flat queries read the sheet the way a spreadsheet user would: grouping by
 * the text typed in each cell. Cells holding several values ("10, 6") can't be
 * added up, so they are counted and reported instead of silently dropped.
 * Every query is fixed SQL; $1 is the caller's company.
 */

const Row = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
type Row = z.infer<typeof Row>;

type Comparison = {
  title: string;
  description: string;
  flatSql: string;
  normalizedSql: string;
  /** Turns both result sets into the differences and the anomaly behind them. */
  explain: (flat: Row[], normalized: Row[]) => { differences: string[]; anomaly: string };
};

const SINGLE = "quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9.]+$'"; // a cell with exactly one value

const pkr = (n: unknown) => `PKR ${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const COMPARISONS = {
  customer_cities: {
    title: "Where is each customer?",
    description: "Each customer's city: the flat sheet repeats it on every row, the normalized design stores it once.",
    flatSql: `
      SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
             count(DISTINCT customer_city)::int AS city_count
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email, customer_name ORDER BY customer`,
    normalizedSql: `SELECT name AS customer, city AS cities, 1 AS city_count FROM customers WHERE org_id = $1 ORDER BY customer`,
    explain: (flat) => {
      const split = flat.filter((r) => Number(r.city_count) > 1);
      return {
        differences: split.map((r) => `${r.customer}: the flat sheet says ${r.cities}; the customers table stores one city.`),
        anomaly: split.length
          ? "Update anomaly: the city is repeated on every order row, so when a customer moved only some rows were changed. " +
            "In 3NF the city is stored once, in customers, so it can't disagree with itself."
          : "No customer has two cities in this company's sheet.",
      };
    },
  },
  units_by_product: {
    title: "Units sold per product",
    description: "Total units per product, from the flat sheet's text cells and from order_items.",
    flatSql: `
      SELECT product_name AS product,
             sum(quantity::int) FILTER (WHERE ${SINGLE})::int AS units,
             count(*) FILTER (WHERE NOT (${SINGLE}))::int     AS rows_not_countable
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY product_name ORDER BY product`,
    normalizedSql: `
      SELECT p.name AS product, coalesce(sum(i.quantity), 0)::int AS units, 0 AS rows_not_countable
      FROM products p LEFT JOIN order_items i USING (org_id, product_id)
      WHERE p.org_id = $1 GROUP BY p.product_id, p.name ORDER BY product`,
    explain: (flat, normalized) => {
      const flatUnits = new Map(flat.map((r) => [String(r.product), Number(r.units ?? 0)]));
      const differences = normalized
        .filter((r) => flatUnits.get(String(r.product)) !== Number(r.units))
        .map((r) => `${r.product}: ${flatUnits.get(String(r.product)) ?? 0} units in the flat sheet, ${r.units} in order_items.`);
      const lists = flat.filter((r) => Number(r.rows_not_countable) > 0).map((r) => `"${r.product}"`);
      if (lists.length) differences.push(`The flat sheet also has product cells listing several products: ${lists.join(", ")}.`);
      return {
        differences,
        anomaly: lists.length
          ? "First normal form is broken: some cells hold several products and quantities, so their units can't be added up " +
            "or found under the right product. The normalized design has one row per product per order."
          : "Every cell holds one value, so the totals agree.",
      };
    },
  },
  revenue_by_category: {
    title: "Revenue per category",
    description: "Revenue by category, grouping the flat sheet by the category text typed on each row.",
    flatSql: `
      SELECT category, round(sum(unit_price::numeric * quantity::int) FILTER (WHERE ${SINGLE}), 2)::float8 AS revenue,
             count(*) FILTER (WHERE NOT (${SINGLE}))::int AS rows_not_countable
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY category ORDER BY category`,
    normalizedSql: `
      SELECT c.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, 0 AS rows_not_countable
      FROM categories c
      JOIN products p    ON p.org_id = c.org_id AND p.category_id = c.category_id
      JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE c.org_id = $1 GROUP BY c.name ORDER BY category`,
    explain: (flat, normalized) => {
      const real = new Set(normalized.map((r) => String(r.category)));
      const fake = flat.filter((r) => !real.has(String(r.category))).map((r) => `"${r.category}"`);
      const flatRevenue = new Map(flat.map((r) => [String(r.category), Number(r.revenue ?? 0)]));
      const differences = normalized
        .filter((r) => flatRevenue.get(String(r.category)) !== Number(r.revenue))
        .map((r) => `${r.category}: ${pkr(flatRevenue.get(String(r.category)) ?? 0)} in the flat sheet, ${pkr(r.revenue)} normalized.`);
      if (fake.length) differences.push(`Categories that exist only in the flat sheet: ${fake.join(", ")}.`);
      return {
        differences,
        anomaly: fake.length
          ? "The category is typed on every row, so a cell listing several products produces combined 'categories' that " +
            "don't exist, and their revenue is missing from the real ones. In 3NF each category is one row in categories."
          : "The category totals agree.",
      };
    },
  },
  total_revenue: {
    title: "Total revenue",
    description: "The company's total revenue, summed from the flat sheet and from order_items.",
    flatSql: `
      SELECT round(coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE ${SINGLE}), 0), 2)::float8 AS revenue,
             count(*) FILTER (WHERE NOT (${SINGLE}))::int AS rows_not_countable
      FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: `
      SELECT round(coalesce(sum(quantity * unit_price), 0), 2)::float8 AS revenue, 0 AS rows_not_countable
      FROM order_items WHERE org_id = $1`,
    explain: (flat, normalized) => {
      const f = Number(flat[0]?.revenue ?? 0);
      const n = Number(normalized[0]?.revenue ?? 0);
      const skipped = Number(flat[0]?.rows_not_countable ?? 0);
      return {
        differences:
          f === n ? [] : [`The flat sheet adds up to ${pkr(f)}; the normalized tables to ${pkr(n)}: ${pkr(n - f)} is missing.`],
        anomaly: skipped
          ? `${skipped} row(s) of the flat sheet hold several prices and quantities in one cell, so a plain SUM can't include them. ` +
            "After 1NF every line has one price and one quantity, and nothing is lost."
          : "Every row could be added up, so the totals agree.",
      };
    },
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export const ComparisonResult = z.object({
  question: z.enum(COMPARISON_NAMES),
  title: z.string(),
  flat: z.object({ table: z.literal("staging.flat_sales"), rows: z.array(Row) }),
  normalized: z.object({ tables: z.string(), rows: z.array(Row) }),
  differences: z.array(z.string()),
  anomaly: z.string(),
});
export type ComparisonResult = z.infer<typeof ComparisonResult>;

export async function compareDesigns(db: Db, orgId: string, question: ComparisonName): Promise<ComparisonResult> {
  const c: Comparison = COMPARISONS[question];
  const flat = (await db.query(c.flatSql, [orgId])).rows as Row[];
  const normalized = (await db.query(c.normalizedSql, [orgId])).rows as Row[];
  return {
    question,
    title: c.title,
    flat: { table: "staging.flat_sales", rows: flat },
    normalized: { tables: "customers, categories, products, orders, order_items", rows: normalized },
    ...c.explain(flat, normalized),
  };
}

export function comparisonAsText(r: ComparisonResult): string {
  if (r.flat.rows.length === 0 && r.normalized.rows.length === 0) {
    return `${r.title}: your company has no sales data to compare yet.`;
  }
  return [
    `${r.title}`,
    r.differences.length ? "Differences:" : "No differences.",
    ...r.differences.map((d) => `- ${d}`),
    `Why: ${r.anomaly}`,
  ].join("\n");
}
