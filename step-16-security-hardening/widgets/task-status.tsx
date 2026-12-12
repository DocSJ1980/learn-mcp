// TaskStatus: the screen for a sales report built in the background (step 14).
// It shows the run's progress (a bar, the step, pages read) and, once the
// report is built, the report itself: revenue, orders, best month, top
// product and customer, and revenue by month.
//
// Shown with generate_sales_report and get_report_status. While the report is
// still being built it asks the server again every few seconds with
// get_report_status, through the host like any other tool call, so it works
// the same in a client with MCP tasks (Claude) and one without (ChatGPT).
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { type App } from "@modelcontextprotocol/ext-apps/react";
import { Card, callTool, count, money, mount, resultText, Status, type ToolResult, useStockroomApp } from "./shared";

/** How often to check while the report is being built: the task's pollIntervalMs. */
const POLL_MS = 3_000;
/** Stop checking after 10 minutes on screen; the text answer still has the report id. */
const POLL_LIMIT = 200;

const Month = z.object({ year: z.number(), month: z.number(), revenue: z.number(), orders: z.number() });
/** What get_report_status returns (src/sales-report.ts ReportStatus), as much as this screen reads. */
const Report = z.object({
  report_id: z.string(),
  period: z.object({ from: z.string(), to: z.string() }),
  status: z.string(),
  current_step: z.string().default("starting"),
  progress: z.object({ pages_done: z.number(), pages_total: z.number(), orders_total: z.number(), percent: z.number() }).nullable().default(null),
  confirmation: z.object({ months: z.number(), orders: z.number(), pages: z.number() }).nullable().default(null),
  summary: z
    .object({
      revenue: z.number(),
      orders: z.number(),
      best_month: Month.nullable(),
      top_product: z.object({ name: z.string(), revenue: z.number() }).nullable(),
      top_customer: z.object({ name: z.string(), revenue: z.number() }).nullable(),
      months: z.array(Month),
    })
    .nullable()
    .default(null),
  reason: z.string().nullable().default(null),
});
type Report = z.infer<typeof Report>;

const parse = (structured: unknown) => Report.safeParse(structured).data ?? null;

/** Still being built: keep checking. */
const inProgress = (r: Report) => r.status === "running" || r.status === "awaiting_confirmation";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthName = (m: { year: number; month: number }) => `${MONTHS[m.month - 1]} ${m.year}`;
function periodLabel(p: { from: string; to: string }) {
  const [fy, fm] = p.from.split("-").map(Number) as [number, number];
  const [ty, tm] = p.to.split("-").map(Number) as [number, number];
  return fm === 1 && tm === 12 && fy === ty ? String(fy) : `${monthName({ year: fy, month: fm })} to ${monthName({ year: ty, month: tm })}`;
}

const STATUS_TEXT: Record<string, string> = {
  running: "Building",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Ready, waiting for an admin to approve it",
  published: "Published",
  refused: "Not published",
  failed: "Failed",
  expired: "Expired",
  cancelled: "Cancelled",
};

function TaskStatus() {
  const { app, data, error, waiting, setData, setError } = useStockroomApp("task-status", parse);
  const [checks, setChecks] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // While the report is being built, ask again every few seconds. The company
  // comes from the user's token on the server, never from this page.
  useEffect(() => {
    if (!app || !data || !inProgress(data) || checks >= POLL_LIMIT) return;
    timer.current = setTimeout(async () => {
      const result = await callTool(app, "get_report_status", { report_id: data.report_id }, parse);
      setChecks((n) => n + 1);
      if (!result.ok) return setError(result.message);
      setError(null);
      setData(result.data);
      // When it finishes, tell the model quietly, so "what was the top product?" refers to this report.
      if (!inProgress(result.data)) {
        app.updateModelContext({ content: [{ type: "text", text: `The sales report on screen has finished:\n${result.text}` }] }).catch(() => {});
      }
    }, POLL_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [app, data, checks, setData, setError]);

  return (
    <Card title="Sales report" subtitle={data ? `${periodLabel(data.period)} · ${data.report_id}` : undefined}>
      <Status waiting={waiting} error={error} />
      {data ? <Progress report={data} /> : null}
      {app && data?.status === "awaiting_confirmation" ? <Confirm app={app} report={data} onError={setError} /> : null}
      {data && !inProgress(data) && data.reason ? <p className={data.summary ? "muted" : "error"}>{data.reason}</p> : null}
      {data?.summary ? <Summary report={data} /> : null}
      {data && inProgress(data) && checks >= POLL_LIMIT ? <p className="muted">Stopped checking. Ask for the report's status to see it again.</p> : null}
    </Card>
  );
}

function Progress({ report }: { report: Report }) {
  const percent = report.summary ? 100 : report.progress?.percent ?? 0;
  const label = STATUS_TEXT[report.status] ?? report.status;
  const done = !inProgress(report);
  return (
    <section aria-label="Progress">
      <div className="progress-head">
        <strong>{label}</strong>
        <span className="muted">{percent}%</span>
      </div>
      <div className={`progress ${done && !report.summary ? "stopped" : ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <div style={{ width: `${percent}%` }} />
      </div>
      <p className="muted">
        {report.status === "awaiting_confirmation" && report.confirmation
          ? `This report covers ${report.confirmation.months} months (${count(report.confirmation.orders)} orders, ${count(report.confirmation.pages)} pages). That is more than a year of orders. Build it?`
          : report.progress && inProgress(report)
            ? `Step: ${report.current_step}. ${count(report.progress.pages_done)} of ${count(report.progress.pages_total)} pages read, ${count(report.progress.orders_total)} orders in the period.`
            : `Step: ${report.current_step}.`}
      </p>
    </section>
  );
}

/**
 * The size confirmation on screen, for every client: Build calls
 * confirm_sales_report with true, Cancel with false. The server checks that the
 * person answering started the report; the next status check shows the result.
 */
function Confirm({ app, report, onError }: { app: App; report: Report; onError: (message: string | null) => void }) {
  const [busy, setBusy] = useState<"build" | "cancel" | null>(null);
  const [sent, setSent] = useState(false);
  async function answer(build: boolean) {
    setBusy(build ? "build" : "cancel");
    try {
      const result = (await app.callServerTool({ name: "confirm_sales_report", arguments: { report_id: report.report_id, build } })) as ToolResult;
      if (result.isError) return onError(resultText(result) || "The answer was not accepted.");
      onError(null);
      setSent(true);
      app.updateModelContext({ content: [{ type: "text", text: `The user answered the size confirmation on screen: ${resultText(result)}` }] }).catch(() => {});
    } catch (error) {
      onError(`The chat app could not reach the server (${error instanceof Error ? error.message : "unknown error"}). Try again.`);
    } finally {
      setBusy(null);
    }
  }
  if (sent) return <p className="muted" aria-live="polite">Answer sent. Updating…</p>;
  return (
    <div className="toolbar" role="group" aria-label="Confirm the report's size">
      <button type="button" className="primary" disabled={busy !== null} onClick={() => answer(true)}>
        {busy === "build" ? "Sending…" : "Build this report"}
      </button>
      <button type="button" disabled={busy !== null} onClick={() => answer(false)}>
        {busy === "cancel" ? "Sending…" : "Cancel it"}
      </button>
    </div>
  );
}

function Summary({ report }: { report: Report }) {
  const s = report.summary!;
  const max = Math.max(...s.months.map((m) => m.revenue), 1);
  const width = 560;
  const height = 160;
  const bottom = 22;
  const slot = width / Math.max(s.months.length, 1);
  const bar = Math.min(slot * 0.7, 36);
  return (
    <section aria-label="Report">
      <div className="totals">
        <span>Revenue <strong>{money(s.revenue)}</strong></span>
        <span>Orders <strong>{count(s.orders)}</strong></span>
        {s.best_month ? <span>Best month <strong>{monthName(s.best_month)}</strong></span> : null}
      </div>
      <div className="totals">
        {s.top_product ? <span>Top product <strong>{s.top_product.name}</strong> ({money(s.top_product.revenue)})</span> : null}
        {s.top_customer ? <span>Top customer <strong>{s.top_customer.name}</strong> ({money(s.top_customer.revenue)})</span> : null}
      </div>
      <div className="chart">
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Revenue by month, in PKR">
          {s.months.map((m, i) => {
            const h = Math.max((m.revenue / max) * (height - bottom - 8), m.revenue > 0 ? 2 : 0);
            const x = i * slot + (slot - bar) / 2;
            // Label every month for a year; every third for longer periods, so the labels fit.
            const labelled = s.months.length <= 12 || i % 3 === 0;
            return (
              <g key={`${m.year}-${m.month}`}>
                <rect className="bar" x={x} y={height - bottom - h} width={bar} height={h} rx={2}>
                  <title>{`${monthName(m)}: ${money(m.revenue)}, ${count(m.orders)} orders`}</title>
                </rect>
                {labelled ? (
                  <text x={x + bar / 2} y={height - 6} textAnchor="middle">
                    {s.months.length <= 12 ? MONTHS[m.month - 1] : `${MONTHS[m.month - 1]} ${String(m.year).slice(2)}`}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}

mount(<TaskStatus />);
