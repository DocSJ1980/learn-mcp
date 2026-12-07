// OrdersTable: the screen for list_orders. Shows one page of orders and lets
// the user page through them without asking the model again.
import { useState } from "react";
import { OrdersPage } from "../src/sales-schemas";
import { Card, callTool, count, money, mount, Status, useStockroomApp } from "./shared";

const parse = (structured: unknown) => OrdersPage.safeParse(structured).data ?? null;

function OrdersTable() {
  const { app, data, error, waiting, setData, setError } = useStockroomApp("orders-table", parse);
  // The pages seen so far, so the user can go back without a cursor for "previous".
  const [history, setHistory] = useState<OrdersPage[]>([]);
  const [busy, setBusy] = useState(false);

  async function nextPage() {
    if (!app || !data?.next_cursor) return;
    setBusy(true);
    // Same filters as the page on screen, plus its cursor: list_orders refuses a
    // cursor with other filters. No company id: the server takes it from the token.
    const { from, to, customer_id, product_id } = data.filters;
    const args = {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(customer_id ? { customer_id } : {}),
      ...(product_id ? { product_id } : {}),
      limit: Math.max(data.orders.length, 1),
      cursor: data.next_cursor,
    };
    const result = await callTool(app, "list_orders", args, parse);
    setBusy(false);
    if (!result.ok) return setError(result.message);
    setHistory((pages) => [...pages, data]);
    setData(result.data);
  }

  function previousPage() {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((pages) => pages.slice(0, -1));
    setData(previous);
  }

  const shownBefore = history.reduce((sum, page) => sum + page.orders.length, 0);
  const filters = data ? describeFilters(data.filters) : "";

  return (
    <Card title="Orders" subtitle={data ? `${count(data.total_matching)} orders${filters}` : undefined}>
      <Status waiting={waiting} error={error} />
      {data && data.orders.length === 0 ? <p className="muted">No orders match these filters.</p> : null}
      {data && data.orders.length > 0 ? (
        <>
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Orders, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Order</th>
                  <th scope="col">Date</th>
                  <th scope="col">Customer</th>
                  <th scope="col">City</th>
                  <th scope="col" className="num">Items</th>
                  <th scope="col" className="num">Units</th>
                  <th scope="col" className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {data.orders.map((order) => (
                  // Customer names come from the database, typed by people: React
                  // renders them as text, never as HTML (lesson 20.7).
                  <tr key={order.order_id}>
                    <td>{order.order_id}</td>
                    <td>{order.order_date}</td>
                    <td>{order.customer}</td>
                    <td>{order.city}</td>
                    <td className="num">{count(order.items)}</td>
                    <td className="num">{count(order.units)}</td>
                    <td className="num">{money(order.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="toolbar">
            <span className="muted">
              Showing {count(shownBefore + 1)} to {count(shownBefore + data.orders.length)} of {count(data.total_matching)}
            </span>
            <span className="spacer" />
            <button type="button" onClick={previousPage} disabled={busy || history.length === 0}>
              Previous
            </button>
            <button type="button" onClick={nextPage} disabled={busy || !data.next_cursor}>
              {busy ? "Loading…" : "Next page"}
            </button>
          </div>
        </>
      ) : null}
    </Card>
  );
}

function describeFilters(filters: OrdersPage["filters"]): string {
  const parts: string[] = [];
  if (filters.from) parts.push(`from ${filters.from}`);
  if (filters.to) parts.push(`to ${filters.to}`);
  if (filters.customer_id) parts.push(`customer #${filters.customer_id}`);
  if (filters.product_id) parts.push(`with product #${filters.product_id}`);
  return parts.length ? `, ${parts.join(", ")}` : ", newest first";
}

mount(<OrdersTable />);
