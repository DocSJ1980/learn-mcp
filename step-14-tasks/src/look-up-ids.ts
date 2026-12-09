import { z } from "zod";
import type { Db } from "./db";
import { LookUpIdsResult } from "./sales-schemas";

/**
 * look_up_ids: turns the names a user says ("Al-Noor Mart", "Basmati Rice 5kg",
 * "SR-1001") into the ids create_order and the list_orders filters need.
 *
 * It shows no screen. Before step 9 the model found ids with get_sales_summary,
 * but that tool now draws a sales chart, so a plain "record 5 rice for Al-Noor
 * Mart" put a chart in the chat before the order (seen in testing). A lookup
 * that is only a lookup keeps the screens for when the user asked to see something.
 */
export const MAX_MATCHES = 10;

export const LookUpIdsInput = z
  .strictObject({
    customer: z.string().trim().min(2).max(80).optional().describe("Part of a customer's name, e.g. 'Al-Noor' or 'Karachi Foods'."),
    product: z.string().trim().min(2).max(80).optional().describe("Part of a product's name or its code, e.g. 'basmati' or 'SR-1001'."),
  })
  .refine((args) => args.customer || args.product, "Give a customer, a product, or both.");
export type LookUpIdsArgs = z.infer<typeof LookUpIdsInput>;

export { LookUpIdsResult };

export async function lookUpIds(db: Db, orgId: string, args: LookUpIdsArgs): Promise<LookUpIdsResult> {
  // position(... in ...) rather than LIKE, so % and _ in the user's words are
  // plain characters, not wildcards. org_id in every WHERE, as well as row-level security.
  const customers = args.customer
    ? (
        await db.query<{ customer_id: number; name: string; city: string }>(
          `SELECT customer_id, name, city FROM customers
            WHERE org_id = $1 AND position(lower($2) in lower(name)) > 0
            ORDER BY length(name), name LIMIT $3`,
          [orgId, args.customer, MAX_MATCHES],
        )
      ).rows
    : [];
  const products = args.product
    ? (
        await db.query<{ product_id: number; name: string; sku: string | null; list_price: string }>(
          `SELECT product_id, name, sku, list_price FROM products
            WHERE org_id = $1 AND (position(lower($2) in lower(name)) > 0 OR upper(sku) = upper($2))
            ORDER BY length(name), name LIMIT $3`,
          [orgId, args.product, MAX_MATCHES],
        )
      ).rows.map((p) => ({ ...p, list_price: Number(p.list_price) }))
    : [];
  return { customers, products };
}

export function lookUpIdsAsText(args: LookUpIdsArgs, result: LookUpIdsResult): string {
  const lines: string[] = [];
  if (args.customer) {
    lines.push(
      result.customers.length
        ? `Customers matching "${args.customer}": ` + result.customers.map((c) => `${c.name} (${c.city}) customer_id ${c.customer_id}`).join("; ")
        : `No customer in your company matches "${args.customer}". Ask the user for the exact name, or open_order_form so they can pick.`,
    );
  }
  if (args.product) {
    lines.push(
      result.products.length
        ? `Products matching "${args.product}": ` +
            result.products.map((p) => `${p.name}${p.sku ? ` [${p.sku}]` : ""} product_id ${p.product_id}, PKR ${p.list_price}`).join("; ")
        : `No product in your company matches "${args.product}". Try find_products to search by what it is for.`,
    );
  }
  if (result.customers.length > 1 || result.products.length > 1) lines.push("More than one match: if it isn't clear which one the user means, ask before recording anything.");
  return lines.join("\n");
}
