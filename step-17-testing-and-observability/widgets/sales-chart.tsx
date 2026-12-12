// SalesChart: the screen for get_sales_summary. A bar chart of revenue by
// month, product or customer, with buttons that ask the server for another
// grouping over the same dates.
import { useState } from "react";
import { GROUPS, type Group, SalesSummary } from "../src/sales-schemas";
import { Card, callTool, count, money, mount, Status, useStockroomApp } from "./shared";

const parse = (structured: unknown) => SalesSummary.safeParse(structured).data ?? null;

const GROUP_LABEL: Record<Group, string> = { month: "By month", product: "By product", customer: "By customer" };

/** Short axis labels: 1.2M, 340K. The exact figure is in each bar's tooltip and the table below. */
function compact(amount: number): string {
  if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(1)}M`;
  if (amount >= 1_000) return `${Math.round(amount / 1_000)}K`;
  return String(Math.round(amount));
}

function SalesChart() {
  const { app, data, error, waiting, setData, setError } = useStockroomApp("sales-chart", parse);
  const [busy, setBusy] = useState<Group | null>(null);

  async function regroup(group: Group) {
    if (!app || !data || group === data.group_by) return;
    setBusy(group);
    // Same dates as the chart on screen. The company comes from the token, never from here.
    const args = { group_by: group, ...(data.from ? { from: data.from } : {}), ...(data.to ? { to: data.to } : {}), limit: 12 };
    const result = await callTool(app, "get_sales_summary", args, parse);
    setBusy(null);
    if (!result.ok) return setError(result.message);
    setError(null);
    setData(result.data);
    // Tell the model, quietly, what the user is now looking at, so a follow-up
    // like "why is the top one so high?" refers to this chart.
    app.updateModelContext({ content: [{ type: "text", text: `The user switched the sales chart to ${GROUP_LABEL[group].toLowerCase()}:\n${result.text}` }] }).catch(() => {});
  }

  const range = data ? `${data.from ?? "first sale"} to ${data.to ?? "latest sale"}` : undefined;
  // Months read left to right in time; the server sends the latest first.
  const rows = data ? (data.group_by === "month" ? [...data.rows].reverse() : data.rows) : [];

  return (
    <Card title="Sales" subtitle={range}>
      <div className="toolbar" role="group" aria-label="Group sales">
        {GROUPS.map((group) => (
          <button key={group} type="button" aria-pressed={data?.group_by === group} disabled={!data || busy !== null} onClick={() => regroup(group)}>
            {busy === group ? "Loading…" : GROUP_LABEL[group]}
          </button>
        ))}
      </div>
      <Status waiting={waiting} error={error} />
      {data && rows.length === 0 ? <p className="muted">No sales in this range.</p> : null}
      {data && rows.length > 0 ? (
        <>
          <BarChart rows={rows.map((r) => ({ label: r.label, value: r.revenue }))} horizontal={data.group_by !== "month"} />
          {data.others ? (
            <p className="muted">
              Plus {count(data.others.groups)} more {data.group_by === "month" ? "earlier months" : `${data.group_by}s`}: {money(data.others.revenue)}.
            </p>
          ) : null}
          <div className="totals" aria-label="Totals for the range">
            <span>Revenue <strong>{money(data.total.revenue)}</strong></span>
            <span>Orders <strong>{count(data.total.orders)}</strong></span>
            <span>Units <strong>{count(data.total.units)}</strong></span>
          </div>
        </>
      ) : null}
    </Card>
  );
}

type Bar = { label: string; value: number };

/** "2025-07" → "Jul 25". */
function monthLabel(month: string): string {
  const [year, m] = month.split("-");
  const name = new Date(Date.UTC(Number(year), Number(m) - 1, 1)).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${name} ${year?.slice(2)}`;
}

/**
 * A plain SVG bar chart: no chart library, so the page stays small. Months are
 * vertical bars in date order; products and customers are horizontal bars,
 * biggest first, so long names stay readable. Every bar has a <title> with the
 * exact amount (a tooltip and the screen reader's text).
 */
function BarChart({ rows, horizontal }: { rows: Bar[]; horizontal: boolean }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  if (horizontal) {
    const rowHeight = 24;
    const labelWidth = 150;
    const width = 560;
    const barSpace = width - labelWidth - 70;
    return (
      <div className="chart">
        <svg viewBox={`0 0 ${width} ${rows.length * rowHeight + 4}`} role="img" aria-label="Revenue by group, in PKR">
          {rows.map((row, i) => {
            const y = i * rowHeight + 2;
            const w = Math.max((row.value / max) * barSpace, 2);
            const name = row.label.length > 22 ? `${row.label.slice(0, 21)}…` : row.label;
            return (
              <g key={row.label}>
                <text x={labelWidth - 6} y={y + 15} textAnchor="end">{name}</text>
                <rect className="bar" x={labelWidth} y={y + 3} width={w} height={rowHeight - 8} rx={3}>
                  <title>{`${row.label}: ${money(row.value)}`}</title>
                </rect>
                <text className="value" x={labelWidth + w + 6} y={y + 15}>{compact(row.value)}</text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }
  const width = 560;
  const height = 200;
  const bottom = 24;
  const top = 16;
  const slot = width / rows.length;
  const barWidth = Math.min(slot * 0.7, 48);
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Revenue by month, in PKR">
        {rows.map((row, i) => {
          const h = Math.max((row.value / max) * (height - bottom - top), 2);
          const x = i * slot + (slot - barWidth) / 2;
          const y = height - bottom - h;
          return (
            <g key={row.label}>
              <rect className="bar" x={x} y={y} width={barWidth} height={h} rx={3}>
                <title>{`${row.label}: ${money(row.value)}`}</title>
              </rect>
              <text className="value" x={x + barWidth / 2} y={y - 4} textAnchor="middle">{compact(row.value)}</text>
              <text x={x + barWidth / 2} y={height - 8} textAnchor="middle">{monthLabel(row.label)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

mount(<SalesChart />);
