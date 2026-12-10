import { z } from "zod";
import { createOrder, CreateOrderInput, MAX_LINES, OrderInputError, type CreatedOrder } from "./create-order";
import type { Db } from "./db";
import type { Draft, DraftLine } from "./user-state";

/**
 * The draft order tools' schemas and database reads. The draft itself lives in
 * the user's UserState object and holds only ids and quantities; names and
 * prices are read from the company's own tables each time it is shown.
 */

const { customer_id, items } = CreateOrderInput.shape;

export const AddToDraftInput = z.strictObject({
  customer_id: customer_id.optional().describe("The customer the order is for. Find ids with look_up_ids. Replaces the draft's customer."),
  items: items.optional().describe(`Products to add, with quantities (added to any already on the draft). At most ${MAX_LINES} products on a draft.`),
});
export type AddToDraftArgs = z.infer<typeof AddToDraftInput>;

export const DraftView = z.object({
  empty: z.boolean(),
  customer_id: z.number().int().nullable(),
  customer: z.string().nullable(),
  lines: z.array(
    z.object({ product_id: z.number().int(), product: z.string(), quantity: z.number().int(), unit_price: z.number(), line_total: z.number() }),
  ),
  total: z.number(),
  submitting: z.boolean(),
  expires_at: z.string().nullable(),
});
export type DraftView = z.infer<typeof DraftView>;

/** Refuses ids that aren't this company's before they reach the draft. */
export async function checkDraftIds(db: Db, orgId: string, customerId: number | undefined, lines: DraftLine[]): Promise<void> {
  if (customerId !== undefined) {
    const found = await db.query("SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2", [orgId, customerId]);
    if (!found.rowCount) throw new OrderInputError(`No customer #${customerId} in your company. Nothing was added. Find the right id with look_up_ids.`);
  }
  const ids = lines.map((l) => l.product_id);
  if (new Set(ids).size !== ids.length) throw new OrderInputError("A product appears more than once. List each product once with its total quantity.");
  if (ids.length) {
    const { rows } = await db.query<{ product_id: number }>("SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY($2::int[])", [orgId, ids]);
    const missing = ids.filter((id) => !rows.some((r) => r.product_id === id));
    if (missing.length) {
      throw new OrderInputError(`No product ${missing.map((id) => `#${id}`).join(", ")} in your company. Nothing was added. Find product ids with look_up_ids.`);
    }
  }
}

export async function viewDraft(db: Db, orgId: string, draft: Draft): Promise<DraftView> {
  const customer = draft.customerId === null
    ? null
    : (await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2", [orgId, draft.customerId])).rows[0]?.name ?? null;
  const { rows } = await db.query<{ product_id: number; name: string; price: number }>(
    "SELECT product_id, name, list_price::float8 AS price FROM products WHERE org_id = $1 AND product_id = ANY($2::int[])",
    [orgId, draft.items.map((l) => l.product_id)],
  );
  const lines = draft.items.map((l) => {
    const product = rows.find((r) => r.product_id === l.product_id);
    const price = product?.price ?? 0;
    return {
      product_id: l.product_id,
      product: product?.name ?? "(no longer in the catalog)",
      quantity: l.quantity,
      unit_price: price,
      line_total: Math.round(l.quantity * price * 100) / 100,
    };
  });
  return {
    empty: false,
    customer_id: draft.customerId,
    customer,
    lines,
    total: Math.round(lines.reduce((n, l) => n + l.line_total * 100, 0)) / 100,
    submitting: draft.submitting,
    expires_at: new Date(draft.updatedAt + 24 * 60 * 60 * 1000).toISOString(),
  };
}

export const EMPTY_DRAFT: DraftView = { empty: true, customer_id: null, customer: null, lines: [], total: 0, submitting: false, expires_at: null };

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export function draftAsText(d: DraftView): string {
  if (d.empty) return "There is no draft order. Start one with add_to_draft.";
  return [
    `Draft order (not recorded yet) for ${d.customer ? `${d.customer} (#${d.customer_id})` : "no customer yet"}:`,
    ...(d.lines.length ? d.lines.map((l) => `- ${l.product} (#${l.product_id}) × ${l.quantity} at ${pkr(l.unit_price)} = ${pkr(l.line_total)}`) : ["- no products yet"]),
    `Total at today's catalog prices: ${pkr(d.total)}.`,
    d.submitting
      ? "A submit was started but not confirmed: call submit_draft again to finish it."
      : "Record it with submit_draft when the user says so. It is cleared if left untouched for 24 hours.",
  ].join("\n");
}

export type SubmittedOrder = CreatedOrder | { alreadySaved: string };

/**
 * Saves the draft's order through create_order's own logic, in one transaction.
 * The draft id is stored on the order, so if an earlier submit saved it but the
 * draft was never cleared, this finds that order instead of making another.
 */
export async function submitOrder(db: Db, orgId: string, draftId: string, args: z.infer<typeof CreateOrderInput>, orderDate: string): Promise<SubmittedOrder> {
  // Two submits of one draft at once: the second waits here, then sees the first's order.
  await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [11_092_026, draftId]);
  const saved = await db.query<{ order_id: string }>("SELECT order_id FROM orders WHERE org_id = $1 AND draft_id = $2", [orgId, draftId]);
  if (saved.rows[0]) return { alreadySaved: saved.rows[0].order_id };
  return createOrder(db, orgId, args, orderDate, draftId);
}
