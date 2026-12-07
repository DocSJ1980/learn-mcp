// OrderForm: the screen for open_order_form. The user picks a customer and
// products with quantities, and pressing Record calls create_order from inside
// the widget, through the host. The server then runs the same checks and the
// same single transaction as when the model calls create_order itself.
import { useMemo, useState } from "react";
import { CreatedOrder, OrderFormOptions } from "../src/sales-schemas";
import { Card, callTool, count, money, mount, Status, useStockroomApp } from "./shared";

const parseOptions = (structured: unknown) => OrderFormOptions.safeParse(structured).data ?? null;
const parseCreated = (structured: unknown) => CreatedOrder.safeParse(structured).data ?? null;

type Line = { key: number; product_id: number | ""; quantity: number };
let nextKey = 1;
const emptyLine = (): Line => ({ key: nextKey++, product_id: "", quantity: 1 });

function OrderForm() {
  const { app, data: options, error, waiting, setError } = useStockroomApp("order-form", parseOptions);
  const [customerId, setCustomerId] = useState<number | "">("");
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  const prices = useMemo(() => new Map(options?.products.map((p) => [p.product_id, p.list_price]) ?? []), [options]);
  const chosen = lines.filter((line): line is Line & { product_id: number } => line.product_id !== "");
  const estimate = chosen.reduce((sum, line) => sum + (prices.get(line.product_id) ?? 0) * line.quantity, 0);
  const duplicate = new Set(chosen.map((l) => l.product_id)).size !== chosen.length;
  const quantityOk = options ? lines.every((l) => Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= options.max_quantity) : false;
  const ready = customerId !== "" && chosen.length > 0 && !duplicate && quantityOk && !saving;

  const update = (key: number, change: Partial<Line>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...change } : l)));

  async function record() {
    if (!app || !ready) return;
    setSaving(true);
    setError(null);
    // Only ids and quantities: create_order sets the order number and copies the
    // catalog prices itself, and takes the company from the signed-in user.
    const args = { customer_id: customerId, items: chosen.map((l) => ({ product_id: l.product_id, quantity: l.quantity })) };
    const result = await callTool(app, "create_order", args, parseCreated);
    setSaving(false);
    if (!result.ok) return setError(result.message);
    setCreated(result.data);
    // Tell the model quietly, with updateModelContext, so it doesn't record the
    // same sale again and can carry on from it. Never a chat message: the order
    // is already saved, and Claude puts a widget's chat message in the user's
    // message box with a caution banner, which reads as if sending it would
    // create the order. A host without updateModelContext simply isn't told; the
    // order is still in list_orders for the model to find.
    if (app.getHostCapabilities()?.updateModelContext) {
      const note = `The user recorded order ${result.data.order_id} with the order form. It is saved; don't record it again.\n${result.text}`;
      app.updateModelContext({ content: [{ type: "text", text: note }] }).catch(() => {});
    }
  }

  function startOver() {
    setCreated(null);
    setCustomerId("");
    setLines([emptyLine()]);
  }

  if (created) {
    return (
      <Card title={`Order ${created.order_id} recorded`} subtitle={`${created.customer} · ${created.order_date}`}>
        <p className="success" role="status">Saved. Prices are the catalog prices at the moment of sale.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Qty</th>
                <th scope="col" className="num">Price</th>
                <th scope="col" className="num">Line total</th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((line) => (
                <tr key={line.product_id}>
                  <td>{line.product}</td>
                  <td className="num">{count(line.quantity)}</td>
                  <td className="num">{money(line.unit_price)}</td>
                  <td className="num">{money(line.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="totals">
          <span>Total <strong>{money(created.total)}</strong></span>
          <span>Units <strong>{count(created.units)}</strong></span>
        </div>
        <div className="toolbar">
          <button type="button" onClick={startOver}>Record another order</button>
        </div>
      </Card>
    );
  }

  return (
    <Card title="New order" subtitle={options?.truncated ? "Showing the first 200 customers and products." : "Pick a customer and products, then press Record."}>
      <Status waiting={waiting} error={error} />
      {options ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void record();
          }}
        >
          <label htmlFor="customer">Customer</label>
          <select id="customer" value={customerId} onChange={(e) => setCustomerId(e.target.value ? Number(e.target.value) : "")} required>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.customer_id} value={c.customer_id}>
                {c.name} · {c.city}
              </option>
            ))}
          </select>

          {lines.map((line, index) => (
            <div className="line" key={line.key}>
              <div>
                <label htmlFor={`product-${line.key}`}>Product {index + 1}</label>
                <select id={`product-${line.key}`} value={line.product_id} onChange={(e) => update(line.key, { product_id: e.target.value ? Number(e.target.value) : "" })}>
                  <option value="">Choose a product…</option>
                  {options.products.map((p) => (
                    <option key={p.product_id} value={p.product_id}>
                      {p.name} · {money(p.list_price)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor={`qty-${line.key}`}>Qty</label>
                <input
                  id={`qty-${line.key}`}
                  type="number"
                  min={1}
                  max={options.max_quantity}
                  step={1}
                  value={line.quantity}
                  onChange={(e) => update(line.key, { quantity: Number(e.target.value) })}
                />
              </div>
              <button type="button" aria-label={`Remove product ${index + 1}`} disabled={lines.length === 1} onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}>
                ✕
              </button>
            </div>
          ))}

          <div className="toolbar">
            <button type="button" disabled={lines.length >= options.max_lines} onClick={() => setLines((all) => [...all, emptyLine()])}>
              Add product
            </button>
            <span className="spacer" />
            <span className="muted">Estimate {money(estimate)}</span>
            <button type="submit" className="primary" disabled={!ready}>
              {saving ? "Recording…" : "Record order"}
            </button>
          </div>
          {duplicate ? <p className="error">Each product can be on the order once. Change the quantity instead.</p> : null}
          {!quantityOk ? <p className="error">Quantities are whole numbers from 1 to {count(options.max_quantity)}.</p> : null}
        </form>
      ) : null}
    </Card>
  );
}

mount(<OrderForm />);
