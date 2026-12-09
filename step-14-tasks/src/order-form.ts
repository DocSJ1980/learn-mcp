import type { Db } from "./db";
import { MAX_LINES, MAX_QUANTITY } from "./create-order";
import { OrderFormOptions } from "./sales-schemas";

/**
 * open_order_form: the choices the order form needs, for the caller's company
 * only. It records nothing: the form itself calls create_order when the user
 * presses Record, so the write still goes through create_order's checks and
 * its one transaction (step 6).
 *
 * Capped at OPTION_CAP customers and products each, so the tool result stays
 * small enough for a model's context and a widget's payload (lesson 20.3). A
 * Stockroom customer company has a few hundred at most.
 */
export const OPTION_CAP = 200;

export { OrderFormOptions };

export async function orderFormOptions(db: Db, orgId: string): Promise<OrderFormOptions> {
  // org_id in every WHERE as well as row-level security: belt and braces, as in every tool.
  const customers = await db.query<{ customer_id: number; name: string; city: string }>(
    "SELECT customer_id, name, city FROM customers WHERE org_id = $1 ORDER BY name, customer_id LIMIT $2",
    [orgId, OPTION_CAP + 1],
  );
  const products = await db.query<{ product_id: number; name: string; list_price: string }>(
    "SELECT product_id, name, list_price FROM products WHERE org_id = $1 ORDER BY name, product_id LIMIT $2",
    [orgId, OPTION_CAP + 1],
  );
  return {
    customers: customers.rows.slice(0, OPTION_CAP),
    products: products.rows.slice(0, OPTION_CAP).map((p) => ({ product_id: p.product_id, name: p.name, list_price: Number(p.list_price) })),
    truncated: customers.rows.length > OPTION_CAP || products.rows.length > OPTION_CAP,
    max_lines: MAX_LINES,
    max_quantity: MAX_QUANTITY,
  };
}

export function orderFormAsText(options: OrderFormOptions): string {
  const more = options.truncated ? ` (the first ${OPTION_CAP} of each)` : "";
  return (
    `The order form is open, with ${options.customers.length} customers and ${options.products.length} products${more}. ` +
    "The user picks a customer, products and quantities and presses Record; the form then calls create_order itself, " +
    "so don't call create_order for this order unless the user asks you to. If the form isn't shown, ask the user " +
    "for the customer and the products with quantities, and call create_order with their ids."
  );
}
