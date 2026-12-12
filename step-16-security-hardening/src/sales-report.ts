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

/** The Workflow's name in cloudflare.config.ts. The step number keeps it apart from later steps' copies. */
export const REPORT_WORKFLOW = "learn-mcp-step-16-sales-report";

/** The event approve_report sends and the run waits for. Letters, digits, '-' and '_' only. */
export const APPROVAL_EVENT = "approval";
/** The event tasks/update sends when the starter answers the size confirmation (step 14). */
export const CONFIRM_EVENT = "confirmation";
/** A report covering more months than this asks its starter to confirm first. */
export const CONFIRM_ABOVE_MONTHS = 12;
/** The longest period a report may cover. */
export const MAX_MONTHS = 36;
/**
 * The confirmation wait comes in windows: after each one the run checks that
 * the starter is still a member, so a removed user's task is cancelled within
 * one window, without waiting for an answer that can never come.
 */
export const CONFIRM_WINDOW = "10 minutes";
/** 144 windows of 10 minutes: no answer within 24 hours cancels the task. */
export const CONFIRM_WINDOWS = 144;
/** How long a finished report waits for an admin before the run gives up. */
export const APPROVAL_TIMEOUT = "7 days";

/** Orders per page. Each page is one Workflow step, one short transaction, a small saved result. */
export const PAGE_SIZE = 200;
/** A year of more than 100 pages (20,000 orders) is cut short and the report says so. */
export const MAX_PAGES = 100;
/** Products and customers listed by name in a report; the rest are added up as "others". */
export const TOP = 10;

/** A report ID is also the Workflow instance ID: 'rpt_' and 32 hex characters. */
const ReportId = z.string().max(36).regex(/^rpt_[0-9a-f]{32}$/, "a report id looks like rpt_ followed by 32 letters and digits");
export const newReportId = () => `rpt_${crypto.randomUUID().replaceAll("-", "")}`;

export const STATUSES = ["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "failed", "expired", "cancelled"] as const;
export type ReportStatusName = (typeof STATUSES)[number];

/** A calendar month, YYYY-MM. */
const Month = z.string().max(7).regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/, "a month looks like 2025-07");

/** A report's period, in whole months, both ends included. */
export const Period = z.strictObject({ from: Month, to: Month });
export type Period = z.infer<typeof Period>;

/** The months from..to, both included, as [year, month] pairs. */
export function monthsOf(period: Period): { year: number; month: number }[] {
  const [fy, fm] = period.from.split("-").map(Number) as [number, number];
  const [ty, tm] = period.to.split("-").map(Number) as [number, number];
  const out: { year: number; month: number }[] = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? ((y += 1), (m = 1)) : (m += 1)) out.push({ year: y, month: m });
  return out;
}
export const yearPeriod = (year: number): Period => ({ from: `${year}-01`, to: `${year}-12` });
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => `${MONTH_NAMES[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
/** "2025" for a calendar year, else "Jul 2024 to Dec 2025". */
export const periodLabel = (p: Period) =>
  p.from.endsWith("-01") && p.to.endsWith("-12") && p.from.slice(0, 4) === p.to.slice(0, 4) ? p.from.slice(0, 4) : `${monthLabel(p.from)} to ${monthLabel(p.to)}`;

/**
 * What the Workflow is started with: who started it (the tenant envelope),
 * which report, which period, and which tool started it. `year` is the year
 * the period ends in (step 13 reports cover exactly that year).
 */
export const ReportParams = z.strictObject({
  tenant: TenantEnvelopeSchema,
  reportId: ReportId,
  year: z.number().int().min(2000).max(2100),
  period: Period.optional(),
  mode: z.enum(["approval", "task"]).default("approval"),
});
export type ReportParams = z.input<typeof ReportParams>;
/** The period a run covers: its own, or the calendar year (step 13 runs). */
export const periodOfParams = (p: { year: number; period?: Period | undefined }): Period => p.period ?? yearPeriod(p.year);

/** The size confirmation's answer. The user comes from tasks/update's verified token, never from input. */
export const ConfirmPayload = z.strictObject({
  userId: TenantEnvelopeSchema.shape.userId,
  requestId: TenantEnvelopeSchema.shape.requestId,
  accept: z.boolean(),
});
export type ConfirmPayload = z.infer<typeof ConfirmPayload>;

/** What "count orders" saves: the size of the period, for progress and the confirmation. */
export type ReportSize = { months: number; orders: number; pages: number };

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

/** generate_sales_report: a calendar year, or a range of whole months (at most 36). */
export const GenerateReportInput = z
  .strictObject({
    year: StartReportInput.shape.year,
    from_month: Month.optional().describe("First month to include, YYYY-MM, such as 2024-07. Give it with to_month instead of year."),
    to_month: Month.optional().describe("Last month to include, YYYY-MM, such as 2025-12. Give it with from_month instead of year."),
  })
  .refine((a) => (a.from_month === undefined) === (a.to_month === undefined), "Give both from_month and to_month, or neither.")
  .refine((a) => !(a.year !== undefined && a.from_month !== undefined), "Give either year or from_month and to_month, not both.")
  .refine((a) => !a.from_month || !a.to_month || a.from_month <= a.to_month, "from_month must not be after to_month.")
  .refine(
    (a) => !a.from_month || !a.to_month || monthsOf({ from: a.from_month, to: a.to_month }).length <= MAX_MONTHS,
    `A report covers at most ${MAX_MONTHS} months.`,
  );

export const ConfirmReportInput = z.strictObject({
  report_id: ReportId.describe("The id of the report waiting for confirmation, from generate_sales_report or get_report_status."),
  build: z.boolean().describe("The user's own answer: true to build the report at this size, false to cancel it."),
});

export const CancelReportInput = z.strictObject({
  report_id: ReportId.describe("The id of the report to stop, from generate_sales_report or get_report_status."),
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
/** One month's totals. `year` tells the months of a period longer than a year apart. */
const MonthTotal = z.object({ year: z.number().int(), month: z.number().int().min(1).max(12), revenue: Money, orders: z.number().int() });
const ProductTotal = z.object({ product_id: z.number().int(), name: z.string(), revenue: Money, quantity: z.number().int() });
const CustomerTotal = z.object({ customer_id: z.number().int(), name: z.string(), revenue: Money, orders: z.number().int() });

/** A finished report's totals. Small on purpose: one entry per month (at most 36) and the top 10 of each list. */
export const ReportTotals = z.object({
  year: z.number().int(),
  period: Period,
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
  period: Period,
  status: z.enum(STATUSES),
  current_step: z.string(),
  /** How far the run has got: pages of orders read out of the pages in the period, and a percentage. */
  progress: z.object({ pages_done: z.number().int(), pages_total: z.number().int(), orders_total: z.number().int(), percent: z.number().int() }).nullable(),
  /** While it waits for the starter to confirm a report of more than 12 months: the size to confirm. */
  confirmation: z.object({ months: z.number().int(), orders: z.number().int(), pages: z.number().int() }).nullable(),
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

export type ReportRow = {
  report_id: string;
  year: number;
  period_from: string;
  period_to: string;
  mode: "approval" | "task";
  started_by: string;
  orders_total: number | null;
  pages_total: number | null;
  pages_done: number;
  confirmation: ReportSize | null;
  updated_at: Date;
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
export async function recordReport(db: Db, ctx: TenantContext, reportId: string, period: Period, mode: "approval" | "task" = "approval"): Promise<void> {
  await db.query(
    `INSERT INTO reports (org_id, report_id, started_by, year, period_start, period_end, mode)
     VALUES ($1, $2, $3, $4, ($5 || '-01')::date, ($6 || '-01')::date, $7)`,
    [ctx.orgId, reportId, ctx.userId, Number(period.to.slice(0, 4)), period.from, period.to, mode],
  );
}

/** One report of this company, or its latest when reportId is left out. Row-level security hides other companies' reports. */
export async function findReport(db: Db, orgId: string, reportId?: string): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(
    `SELECT report_id, year, status, current_step, totals, approved_by, approved_at, published_at, reason, created_at, updated_at,
            to_char(period_start, 'YYYY-MM') AS period_from, to_char(period_end, 'YYYY-MM') AS period_to, mode, started_by,
            orders_total, pages_total, pages_done, confirmation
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

/** "count orders": records the period's size. A retry writes the same numbers. */
export async function setSize(db: Db, orgId: string, reportId: string, size: ReportSize): Promise<void> {
  await db.query(
    `UPDATE reports SET orders_total = $3, pages_total = $4, current_step = $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, size.orders, size.pages, `counted ${size.orders} orders in ${size.pages} page${size.pages === 1 ? "" : "s"}`],
  );
}

/** A page is read: progress for the status and the task. Only forward, so a retried step never rewinds it. */
export async function setPagesDone(db: Db, orgId: string, reportId: string, page: number, pages: number): Promise<void> {
  await db.query(
    `UPDATE reports SET pages_done = greatest(pages_done, $3), current_step = $4, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, page, `read orders page ${page} of ${Math.max(pages, page)}`],
  );
}

/** A report of more than 12 months stops to ask its starter (the task's input_required). */
export async function askConfirmation(db: Db, orgId: string, reportId: string, size: ReportSize): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'awaiting_confirmation', confirmation = $3::jsonb,
            current_step = 'waiting for the person who started it to confirm the size', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, JSON.stringify(size)],
  );
}

/** The starter confirmed: back to running. Running it again changes nothing. */
export async function resumeAfterConfirmation(db: Db, orgId: string, reportId: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'running', current_step = 'confirmed, reading orders', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`,
    [orgId, reportId],
  );
}

/** How many orders the period has, and so how many pages the run will read. */
export async function countOrders(db: Db, orgId: string, period: Period): Promise<ReportSize> {
  const { rows } = await db.query<{ orders: number }>(
    `SELECT count(*)::int AS orders FROM orders
      WHERE org_id = $1 AND order_date >= ($2 || '-01')::date AND order_date < ($3 || '-01')::date + interval '1 month'`,
    [orgId, period.from, period.to],
  );
  const orders = rows[0]!.orders;
  return { months: monthsOf(period).length, orders, pages: Math.min(MAX_PAGES, Math.max(1, Math.ceil(orders / PAGE_SIZE))) };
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

/**
 * Ends the report without publishing: refused, failed, expired or cancelled,
 * keeping the first reason. Only a report still in progress changes, so a
 * finished one is never rewritten. Returns whether this call ended it.
 */
export async function endReport(
  db: Db,
  orgId: string,
  reportId: string,
  status: "refused" | "failed" | "expired" | "cancelled",
  reason: string,
  from: readonly ReportStatusName[] = ["running", "awaiting_confirmation", "awaiting_approval"],
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE reports SET status = $3, current_step = $3, reason = coalesce(reason, $4), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = ANY($5::text[])`,
    [orgId, reportId, status, reason, from],
  );
  return rowCount === 1;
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
  months: { year: number; month: number; revenue: number; orders: number }[];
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
export async function readPage(db: Db, orgId: string, period: Period, after: PageKey | null, size = PAGE_SIZE): Promise<PageTotals> {
  const page = await db.query<{ order_id: string; order_date: string }>(
    `SELECT order_id, order_date::text AS order_date FROM orders
      WHERE org_id = $1 AND order_date >= ($2 || '-01')::date AND order_date < ($3 || '-01')::date + interval '1 month'
        AND ($4::date IS NULL OR (order_date, order_id) > ($4::date, $5::text))
      ORDER BY order_date, order_id LIMIT $6`,
    [orgId, period.from, period.to, after?.date ?? null, after?.id ?? null, size],
  );
  const ids = page.rows.map((r) => r.order_id);
  const last = page.rows.at(-1);
  const next = page.rows.length === size && last ? { date: last.order_date, id: last.order_id } : null;
  if (!ids.length) return { orders: 0, lines: 0, revenue: 0, months: [], products: [], customers: [], next: null };

  const LINES = "FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])";
  const [all, months, products, customers] = await Promise.all([
    db.query<{ lines: number; revenue: number }>(`SELECT count(*)::int AS lines, coalesce(${REVENUE}, 0) AS revenue ${LINES}`, [orgId, ids]),
    db.query<{ year: number; month: number; revenue: number; orders: number }>(
      `SELECT extract(year FROM o.order_date)::int AS year, extract(month FROM o.order_date)::int AS month,
              ${REVENUE} AS revenue, count(DISTINCT o.order_id)::int AS orders ${LINES} GROUP BY 1, 2`,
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
export function mergePages(period: Period, pages: PageTotals[], truncated = false): ReportTotals {
  const months = new Map<string, { revenue: number; orders: number }>();
  const key = (y: number, m: number) => `${y}-${m}`;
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
      const t = months.get(key(m.year, m.month)) ?? { revenue: 0, orders: 0 };
      months.set(key(m.year, m.month), { revenue: t.revenue + m.revenue, orders: t.orders + m.orders });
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
    year: Number(period.to.slice(0, 4)),
    period,
    orders,
    lines,
    revenue: cents(revenue),
    months: monthsOf(period).map(({ year, month }) => {
      const t = months.get(key(year, month));
      return { year, month, revenue: cents(t?.revenue ?? 0), orders: t?.orders ?? 0 };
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

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** What to tell the model to do next, for each state of a report. */
function nextFor(row: ReportRow): string {
  const restart = row.mode === "task" ? "generate_sales_report" : "start_sales_report";
  switch (row.status) {
    case "running":
      return "The report is still being built. Check again with get_report_status in a few seconds.";
    case "awaiting_confirmation":
      return (
        "The report covers more than 12 months and waits for the person who started it to confirm its size. Unless the app " +
        "has already shown them a form for it, ask them in your own words whether to build it, stating the months and the " +
        "number of orders, then call confirm_sales_report with their answer. Never answer for them. To stop it, use cancel_sales_report."
      );
    case "awaiting_approval":
      return row.approved_by
        ? "An admin has approved it and it is being published. Check again in a few seconds."
        : "The report is ready and waits for a company admin to approve it with approve_report before it is published (up to 7 days).";
    case "published":
      return "The report is published. Share the summary with the user.";
    case "refused":
      return `The report was not published. Tell the user the reason; an admin can start a new report with ${restart}.`;
    case "failed":
      return `The report could not be built. Start a new one with ${restart}; if it fails again, tell the user the sales data is unavailable.`;
    case "expired":
      return `Nobody approved the report in time, so it was not published. Start a new one with ${restart}.`;
    case "cancelled":
      return `The report was cancelled and nothing was published. Tell the user the reason; they can start a new one with ${restart}.`;
  }
}

/** Progress as a whole percentage: reading the pages is most of the work, adding up and saving the rest. */
export function percentDone(row: Pick<ReportRow, "status" | "pages_done" | "pages_total" | "totals">): number {
  if (row.totals || row.status === "awaiting_approval" || row.status === "published") return 100;
  if (!row.pages_total) return 0;
  return Math.min(95, Math.round((Math.min(row.pages_done, row.pages_total) / row.pages_total) * 90));
}

export function reportStatus(row: ReportRow): ReportStatus {
  const t = row.totals;
  const best = t ? [...t.months].sort((a, b) => b.revenue - a.revenue || a.year - b.year || a.month - b.month)[0] ?? null : null;
  return {
    report_id: row.report_id,
    year: row.year,
    period: { from: row.period_from, to: row.period_to },
    status: row.status,
    current_step: row.current_step,
    progress:
      row.pages_total === null
        ? null
        : { pages_done: Math.min(row.pages_done, row.pages_total), pages_total: row.pages_total, orders_total: row.orders_total ?? 0, percent: percentDone(row) },
    confirmation: row.status === "awaiting_confirmation" ? row.confirmation : null,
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
  const progress = s.progress && s.status === "running" ? ` (${s.progress.percent}% done)` : "";
  const head = `Report ${s.report_id} (${periodLabel(s.period)}): ${s.status.replaceAll("_", " ")}, step: ${s.current_step}${progress}.`;
  const sum = s.summary
    ? ` Revenue ${pkr(s.summary.revenue)} from ${s.summary.orders} orders` +
      (s.summary.best_month ? `; best month ${MONTH_NAMES[s.summary.best_month.month - 1]} ${s.summary.best_month.year} (${pkr(s.summary.best_month.revenue)})` : "") +
      (s.summary.top_product ? `; top product ${s.summary.top_product.name}` : "") +
      (s.summary.top_customer ? `; top customer ${s.summary.top_customer.name}` : "") +
      "."
    : "";
  return `${head}${sum}${s.reason ? ` Reason: ${s.reason}` : ""} ${s.next}`;
}

export const startedReportAsText = (s: StartedReport) =>
  `Report ${s.report_id} for ${s.year} started. It is built in the background in a few steps, then waits for a company admin ` +
  "to approve it before it is published. Check it with get_report_status.";

/** The confirmation form's message: states the size, so the user knows what they are agreeing to. */
export const confirmationMessage = (period: Period, size: ReportSize) =>
  `This sales report covers ${size.months} months (${periodLabel(period)}): ${size.orders.toLocaleString("en-US")} orders, ` +
  `read in ${size.pages} page${size.pages === 1 ? "" : "s"}. That is more than a year of orders. Build it?`;
