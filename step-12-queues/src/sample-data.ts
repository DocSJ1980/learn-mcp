import { z } from "zod";
import type { Db } from "./db";
import type { SeedResult } from "./demo-seed";

/**
 * The offer of sample data on a demo server. A company with nothing in it gets
 * this answer from every tool that needs data, so the model asks the user
 * before anything is written to their company.
 */
export class NoDataError extends Error {}

export const NO_DATA_MESSAGE =
  "NO_DATA: this company has no data yet, so nothing was shown or changed. Ask the user whether to load sample data " +
  "(made-up customers, products, orders and sales policies, to try things with). Only if they say yes, call " +
  "load_sample_data, then repeat the request. Never load it without asking.";

export async function hasNoData(db: Db, orgId: string): Promise<boolean> {
  const { rows } = await db.query<{ empty: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM customers WHERE org_id = $1)
        AND NOT EXISTS (SELECT 1 FROM products WHERE org_id = $1)
        AND NOT EXISTS (SELECT 1 FROM policy_documents WHERE org_id = $1) AS empty`,
    [orgId],
  );
  return rows[0]!.empty;
}

export const LoadedSampleData = z.object({
  customers: z.number().int(),
  products: z.number().int(),
  orders: z.number().int(),
  policy_documents: z.number().int(),
});

export const loadedSummary = (s: SeedResult) => ({
  customers: s.customers,
  products: s.products,
  orders: s.orders,
  policy_documents: s.policyDocuments,
});
