import { z } from "zod";
import type { Db } from "./db";
import { REVENUE } from "./business-questions";
import { TenantEnvelopeSchema, type TenantContext } from "./tenant";

/**
 * Year-end sales reports (step 13, REPORTS.md): the schemas, the SQL and the
 * adding-up that the Workflow (src/report-workflow.ts) and the three report
 * tools share. Every query takes the company from a verified context and runs
 * inside a forTenant transaction, so row-level security applies as well.
 */

/** The Workflow's name in wrangler.jsonc. The step number keeps it apart from later steps' copies. */
export const REPORT_WORKFLOW = "learn-mcp-step-13-sales-report";

/** The event approve_report sends and the run waits for. Letters, digits, '-' and '_' only. */
export const APPROVAL_EVENT = "approval";
/** How long a finished report waits for an admin before the run gives up. */
export const APPROVAL_TIMEOUT = "7 days";

/** Orders per page. Each page is one Workflow step, one short transaction, a small saved result. */
export const PAGE_SIZE = 200;
/** A year of more than 100 pages (20,000 orders) is cut short and the report says so. */
export const MAX_PAGES = 100;
/** Products and customers listed by name in a report; the rest are added up as "others". */
export const TOP = 10;

/** A report ID is also the Workflow instance ID: 'rpt_' and 32 hex characters. */
const ReportId = z.string().regex(/^rpt_[0-9a-f]{32}$/, "a report id looks like rpt_ followed by 32 letters and digits");
export const newReportId = () => `rpt_${crypto.randomUUID().replaceAll("-", "")}`;

export const STATUSES = ["running", "awaiting_approval", "published", "refused", "failed", "expired"] as const;
export type ReportStatusName = (typeof STATUSES)[number];

/** What the Workflow is started with: who started it (the tenant envelope), which report, which year. */
export const ReportParams = z.strictObject({
  tenant: TenantEnvelopeSchema,
  reportId: ReportId,
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

/** The approval event's payload. The approver comes from approve_report's verified token, never from input. */
export const ApprovalPayload = z.strictObject({
  approverId: TenantEnvelopeSchema.shape.userId,
  requestId: TenantEnvelopeSchema.shape.requestId,
});
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

// ---------------------------------------------------------------------------
// Tool inputs and outputs
// ---------------------------------------------------------------------------

/** The last full calendar year in Pakistan time: the default report. */
export function lastYear(now = new Date()): number {
  return Number(now.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }).slice(0, 4)) - 1;
}

export const StartReportInput = z.strictObject({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("The calendar year to report on, such as 2025. Leave it out for last year."),
});

export const ReportIdInput = z.strictObject({
  report_id: ReportId.optional().describe("The id start_sales_report returned. Leave it out for the company's most recent report."),
});

export const ApproveReportInput = z.strictObject({
  report_id: ReportId.describe("The id of the report to approve, from start_sales_report or get_report_status."),
});

export const StartedReport = z.object({
  report_id: z.string(),
  year: z.number().int(),
  status: z.literal("running"),
});
export type StartedReport = z.infer<typeof StartedReport>;

const Money = z.number();
const MonthTotal = z.object({ month: z.number().int().min(1).max(12), revenue: Money, orders: z.number().int() });
const ProductTotal = z.object({ product_id: z.number().int(), name: z.string(), revenue: Money, quantity: z.number().int() });
const CustomerTotal = z.object({ customer_id: z.number().int(), name: z.string(), revenue: Money, orders: z.number().int() });

/** A finished report's totals. Small on purpose: 12 months and the top 10 of each list. */
export const ReportTotals = z.object({
  year: z.number().int(),
  orders: z.number().int(),
  lines: z.number().int(),
  revenue: Money,
  months: z.array(MonthTotal),
  top_products: z.array(ProductTotal),
  other_products_revenue: Money,
  top_customers: z.array(CustomerTotal),
  other_customers_revenue: Money,
  truncated: z.boolean(),
});
export type ReportTotals = z.infer<typeof ReportTotals>;

/** What get_report_status returns: the state of the run and, once computed, a short summary. Never the raw pages. */
export const ReportStatus = z.object({
  report_id: z.string(),
  year: z.number().int(),
  status: z.enum(STATUSES),
  current_step: z.string(),
  started_at: z.string(),
  summary: z
    .object({
      revenue: Money,
      orders: z.number().int(),
      best_month: MonthTotal.nullable(),
      top_product: ProductTotal.nullable(),
      top_customer: CustomerTotal.nullable(),
      months: z.array(MonthTotal),
    })
    .nullable(),
  approved_at: z.string().nullable(),
  published_at: z.string().nullable(),
  reason: z.string().nullable(),
  next: z.string(),
});
export type ReportStatus = z.infer<typeof ReportStatus>;

export const ApprovedReport = z.object({
  report_id: z.string(),
  status: z.literal("approval_sent"),
});
export type ApprovedReport = z.infer<typeof ApprovedReport>;

// ---------------------------------------------------------------------------
// The report row
// ---------------------------------------------------------------------------

type ReportRow = {
  report_id: string;
  year: number;
  status: ReportStatusName;
  current_step: string;
  totals: ReportTotals | null;
  approved_by: string | null;
  approved_at: Date | null;
  published_at: Date | null;
  reason: string | null;
  created_at: Date;
};

/** Records a new report for the caller's company, before its run starts, so the status tool can always find it. */
export async function recordReport(db: Db, ctx: TenantContext, reportId: string, year: number): Promise<void> {
  await db.query("INSERT INTO reports (org_id, report_id, started_by, year) VALUES ($1, $2, $3, $4)", [ctx.orgId, reportId, ctx.userId, year]);
}

/** One report of this company, or its latest when reportId is left out. Row-level security hides other companies' reports. */
export async function findReport(db: Db, orgId: string, reportId?: string): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(
    `SELECT report_id, year, status, current_step, totals, approved_by, approved_at, published_at, reason, created_at
       FROM reports WHERE org_id = $1 AND ($2::text IS NULL OR report_id = $2)
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, reportId ?? null],
  );
  return rows[0] ?? null;
}

/** Sets what the run is doing. Only while it is still running, so a late retry never rewinds a finished report. */
export async function setStep(db: Db, orgId: string, reportId: string, step: string): Promise<void> {
  await db.query(
    "UPDATE reports SET current_step = $3, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND status = 'running'",
    [orgId, reportId, step],
  );
}

/** Saves the totals and moves the report to awaiting_approval. Running it again writes the same values. */
export async function saveTotals(db: Db, orgId: string, reportId: string, totals: ReportTotals): Promise<void> {
  await db.query(
    `UPDATE reports SET totals = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for an admin to approve', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [orgId, reportId, JSON.stringify(totals)],
  );
}

/** approve_report records who asked to approve, once. Returns false if it was already approved or isn't waiting. */
export async function markApprovalSent(db: Db, orgId: string, reportId: string, approverId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE reports SET approved_by = $3, approved_at = now(), current_step = 'approved, publishing', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval' AND approved_by IS NULL`,
    [orgId, reportId, approverId],
  );
  return rowCount === 1;
}

/** Publishes the report. Only from awaiting_approval, so a retried step changes nothing the second time. */
export async function publishReport(db: Db, orgId: string, reportId: string, approverId: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'published', current_step = 'published', approved_by = $3,
            approved_at = coalesce(approved_at, now()), published_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, approverId],
  );
}

/** Ends the report without publishing: refused, failed or expired, keeping the first reason. */
export async function endReport(db: Db, orgId: string, reportId: string, status: "refused" | "failed" | "expired", reason: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = $3, current_step = $3, reason = coalesce(reason, $4), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [orgId, reportId, status, reason],
  );
}

// ---------------------------------------------------------------------------
// Reading a year in pages, and adding it up
// ---------------------------------------------------------------------------

/** Where the next page starts: after this order (keyset on order_date, order_id). */
export const PageKey = z.object({ date: z.string(), id: z.string() });
export type PageKey = z.infer<typeof PageKey>;

/** One page's totals: what a "read orders page N" step saves. Small, whatever the page size. */
export type PageTotals = {
  orders: number;
  lines: number;
  revenue: number;
  months: { month: number; revenue: number; orders: number }[];
  products: { product_id: number; name: string; revenue: number; quantity: number }[];
  customers: { customer_id: number; name: string; revenue: number; orders: number }[];
  /** Where the next page starts, or null when this was the last one. */
  next: PageKey | null;
};

/**
 * Reads the next page of the year's orders and adds it up in SQL, so the step
 * spends its time waiting on the database rather than on the Worker's CPU.
 * The page is fixed by `after` (the saved key of the page before), so a retry
 * reads the same orders.
 */
export async function readPage(db: Db, orgId: string, year: number, after: PageKey | null, size = PAGE_SIZE): Promise<PageTotals> {
  const page = await db.query<{ order_id: string; order_date: string }>(
    `SELECT order_id, order_date::text AS order_date FROM orders
      WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($2 + 1, 1, 1)
        AND ($3::date IS NULL OR (order_date, order_id) > ($3::date, $4::text))
      ORDER BY order_date, order_id LIMIT $5`,
    [orgId, year, after?.date ?? null, after?.id ?? null, size],
  );
  const ids = page.rows.map((r) => r.order_id);
  const last = page.rows.at(-1);
  const next = page.rows.length === size && last ? { date: last.order_date, id: last.order_id } : null;
  if (!ids.length) return { orders: 0, lines: 0, revenue: 0, months: [], products: [], customers: [], next: null };

  const LINES = "FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])";
  const [all, months, products, customers] = await Promise.all([
    db.query<{ lines: number; revenue: number }>(`SELECT count(*)::int AS lines, coalesce(${REVENUE}, 0) AS revenue ${LINES}`, [orgId, ids]),
    db.query<{ month: number; revenue: number; orders: number }>(
      `SELECT extract(month FROM o.order_date)::int AS month, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders ${LINES} GROUP BY 1`,
      [orgId, ids],
    ),
    db.query<{ product_id: number; name: string; revenue: number; quantity: number }>(
      `SELECT p.product_id, p.name, ${REVENUE} AS revenue, sum(i.quantity)::int AS quantity
         ${LINES.replace("WHERE", "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE")}
        GROUP BY p.product_id, p.name`,
      [orgId, ids],
    ),
    db.query<{ customer_id: number; name: string; revenue: number; orders: number }>(
      `SELECT c.customer_id, c.name, ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders
         ${LINES.replace("WHERE", "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE")}
        GROUP BY c.customer_id, c.name`,
      [orgId, ids],
    ),
  ]);
  return {
    orders: ids.length,
    lines: all.rows[0]!.lines,
    revenue: all.rows[0]!.revenue,
    months: months.rows,
    products: products.rows,
    customers: customers.rows,
    next,
  };
}

const cents = (n: number) => Math.round(n * 100) / 100;

/** Adds up the pages' totals. A pure function of the saved page results, so the step that runs it needs no database. */
export function mergePages(year: number, pages: PageTotals[], truncated = false): ReportTotals {
  const months = new Map<number, { revenue: number; orders: number }>();
  const products = new Map<number, { name: string; revenue: number; quantity: number }>();
  const customers = new Map<number, { name: string; revenue: number; orders: number }>();
  let orders = 0;
  let lines = 0;
  let revenue = 0;
  for (const p of pages) {
    orders += p.orders;
    lines += p.lines;
    revenue += p.revenue;
    for (const m of p.months) {
      const t = months.get(m.month) ?? { revenue: 0, orders: 0 };
      months.set(m.month, { revenue: t.revenue + m.revenue, orders: t.orders + m.orders });
    }
    // An order sits on exactly one page, so per-page order counts add up without double counting.
    for (const x of p.products) {
      const t = products.get(x.product_id) ?? { name: x.name, revenue: 0, quantity: 0 };
      products.set(x.product_id, { name: x.name, revenue: t.revenue + x.revenue, quantity: t.quantity + x.quantity });
    }
    for (const x of p.customers) {
      const t = customers.get(x.customer_id) ?? { name: x.name, revenue: 0, orders: 0 };
      customers.set(x.customer_id, { name: x.name, revenue: t.revenue + x.revenue, orders: t.orders + x.orders });
    }
  }
  // Highest revenue first; ties by id, so the same pages always give the same report.
  const byRevenue = <T extends { revenue: number }>(a: [number, T], b: [number, T]) => b[1].revenue - a[1].revenue || a[0] - b[0];
  const productList = [...products].sort(byRevenue);
  const customerList = [...customers].sort(byRevenue);
  const rest = <T extends { revenue: number }>(list: [number, T][]) => cents(list.slice(TOP).reduce((s, [, t]) => s + t.revenue, 0));
  return {
    year,
    orders,
    lines,
    revenue: cents(revenue),
    months: Array.from({ length: 12 }, (_, i) => {
      const t = months.get(i + 1);
      return { month: i + 1, revenue: cents(t?.revenue ?? 0), orders: t?.orders ?? 0 };
    }),
    top_products: productList.slice(0, TOP).map(([product_id, t]) => ({ product_id, name: t.name, revenue: cents(t.revenue), quantity: t.quantity })),
    other_products_revenue: rest(productList),
    top_customers: customerList.slice(0, TOP).map(([customer_id, t]) => ({ customer_id, name: t.name, revenue: cents(t.revenue), orders: t.orders })),
    other_customers_revenue: rest(customerList),
    truncated,
  };
}

// ---------------------------------------------------------------------------
// What the tools say
// ---------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** What to tell the model to do next, for each state of a report. */
function nextFor(row: ReportRow): string {
  switch (row.status) {
    case "running":
      return "The report is still being built. Check again with get_report_status in a few seconds.";
    case "awaiting_approval":
      return row.approved_by
        ? "An admin has approved it and it is being published. Check again in a few seconds."
        : "The report is ready and waits for a company admin to approve it with approve_report before it is published (up to 7 days).";
    case "published":
      return "The report is published. Share the summary with the user.";
    case "refused":
      return "The report was not published. Tell the user the reason; an admin can start a new report with start_sales_report.";
    case "failed":
      return "The report could not be built. Start a new one with start_sales_report; if it fails again, tell the user the sales data is unavailable.";
    case "expired":
      return "Nobody approved the report in time, so it was not published. Start a new one with start_sales_report.";
  }
}

export function reportStatus(row: ReportRow): ReportStatus {
  const t = row.totals;
  const best = t ? [...t.months].sort((a, b) => b.revenue - a.revenue || a.month - b.month)[0] ?? null : null;
  return {
    report_id: row.report_id,
    year: row.year,
    status: row.status,
    current_step: row.current_step,
    started_at: row.created_at.toISOString(),
    summary: t
      ? {
          revenue: t.revenue,
          orders: t.orders,
          best_month: best && best.revenue > 0 ? best : null,
          top_product: t.top_products[0] ?? null,
          top_customer: t.top_customers[0] ?? null,
          months: t.months,
        }
      : null,
    approved_at: row.approved_at?.toISOString() ?? null,
    published_at: row.published_at?.toISOString() ?? null,
    reason: row.reason,
    next: nextFor(row),
  };
}

export function reportStatusAsText(s: ReportStatus): string {
  const head = `Report ${s.report_id} (${s.year}): ${s.status.replace("_", " ")}, step: ${s.current_step}.`;
  const sum = s.summary
    ? ` Revenue ${pkr(s.summary.revenue)} from ${s.summary.orders} orders` +
      (s.summary.best_month ? `; best month ${MONTHS[s.summary.best_month.month - 1]} (${pkr(s.summary.best_month.revenue)})` : "") +
      (s.summary.top_product ? `; top product ${s.summary.top_product.name}` : "") +
      (s.summary.top_customer ? `; top customer ${s.summary.top_customer.name}` : "") +
      "."
    : "";
  return `${head}${sum}${s.reason ? ` Reason: ${s.reason}` : ""} ${s.next}`;
}

export const startedReportAsText = (s: StartedReport) =>
  `Report ${s.report_id} for ${s.year} started. It is built in the background in a few steps, then waits for a company admin ` +
  "to approve it before it is published. Check it with get_report_status.";
