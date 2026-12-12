import { z } from "zod";
import type { Db } from "./db";
import type { TenantContext } from "./tenant";

/**
 * get_import_status: how far one of the caller's own imports has got.
 *
 * Read from the imports tables in Neon, which the consumer writes, never from
 * the queue: the model can't see the queue, and the queue doesn't know which
 * rows failed or why. Only imports the caller started, in the caller's
 * company, are visible; another company's import id finds nothing.
 */

/** Failed rows listed one by one up to this many; beyond it, grouped by kind. */
export const MAX_LISTED_FAILURES = 10;

export const ImportStatusInput = z.strictObject({
  import_id: z
    .uuid()
    .max(36)
    .optional()
    .describe("The import id bulk_import_orders returned. Leave it out for your most recent import."),
});

export const ImportStatus = z.object({
  import_id: z.uuid(),
  status: z.enum(["running", "done", "refused"]),
  finished: z.boolean(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  rows_total: z.number().int(),
  rows_imported: z.number().int(),
  rows_failed: z.number().int(),
  rows_waiting: z.number().int(),
  orders_imported: z.number().int(),
  batches_done: z.number().int(),
  batches_total: z.number().int(),
  refused_reason: z.string().nullable(),
  failed_rows: z.array(z.object({ row: z.number().int(), error: z.string() })).describe(`The first ${MAX_LISTED_FAILURES} failed rows, by row number.`),
  failure_kinds: z
    .array(z.object({ kind: z.string(), rows: z.number().int(), first_rows: z.array(z.number().int()) }))
    .describe("Every failed row counted by kind of problem, with the first few row numbers of each."),
});
export type ImportStatus = z.infer<typeof ImportStatus>;

/** The caller's import, or null if there is none with that id (or none at all) for them. */
export async function importStatus(db: Db, ctx: TenantContext, importId?: string): Promise<ImportStatus | null> {
  const head = await db.query<{
    import_id: string;
    status: "queued" | "done" | "refused";
    created_at: Date;
    finished_at: Date | null;
    rows_total: number;
    batches_total: number;
    refused_reason: string | null;
  }>(
    `SELECT import_id, status, created_at, finished_at, rows_total, batches_total, refused_reason
       FROM imports
      WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
      ORDER BY created_at DESC LIMIT 1`,
    [ctx.orgId, ctx.userId, importId ?? null],
  );
  const imp = head.rows[0];
  if (!imp) return null;
  const counts = await db.query<{ ok: number; failed: number; orders: number; batches: number }>(
    `SELECT (SELECT count(*) FILTER (WHERE ok) FROM import_rows WHERE org_id = $1 AND import_id = $2)::int AS ok,
            (SELECT count(*) FILTER (WHERE NOT ok) FROM import_rows WHERE org_id = $1 AND import_id = $2)::int AS failed,
            (SELECT count(DISTINCT order_id) FROM import_rows WHERE org_id = $1 AND import_id = $2 AND ok)::int AS orders,
            (SELECT count(*) FROM import_batches WHERE org_id = $1 AND import_id = $2)::int AS batches`,
    [ctx.orgId, imp.import_id],
  );
  const c = counts.rows[0]!;
  const listed = await db.query<{ row: number; error: string }>(
    `SELECT row_no AS row, error FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok ORDER BY row_no LIMIT ${MAX_LISTED_FAILURES}`,
    [ctx.orgId, imp.import_id],
  );
  // Every error starts with its kind ("Unknown customer: …"), so grouping by it summarizes many failures in a few lines.
  const kinds = await db.query<{ kind: string; rows: number; first_rows: number[] }>(
    `SELECT split_part(error, ':', 1) AS kind, count(*)::int AS rows, (array_agg(row_no ORDER BY row_no))[1:5] AS first_rows
       FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20`,
    [ctx.orgId, imp.import_id],
  );
  const finished = imp.finished_at !== null;
  return {
    import_id: imp.import_id,
    status: imp.status === "queued" ? "running" : imp.status,
    finished,
    started_at: imp.created_at.toISOString(),
    finished_at: imp.finished_at?.toISOString() ?? null,
    rows_total: imp.rows_total,
    rows_imported: c.ok,
    rows_failed: c.failed,
    rows_waiting: Math.max(0, imp.rows_total - c.ok - c.failed),
    orders_imported: c.orders,
    batches_done: c.batches,
    batches_total: imp.batches_total,
    refused_reason: imp.refused_reason,
    failed_rows: listed.rows,
    failure_kinds: kinds.rows,
  };
}

export function importStatusAsText(s: ImportStatus): string {
  const state = s.status === "refused"
    ? `stopped: ${s.refused_reason ?? "refused"}${s.finished ? "" : " (closing the remaining batches)"}`
    : s.finished
      ? "finished"
      : `still running (${s.batches_done} of ${s.batches_total} batches done; check again in a few seconds)`;
  const lines = [
    `Import ${s.import_id} is ${state}.`,
    `${s.rows_imported} of ${s.rows_total} rows imported as ${s.orders_imported} orders, ${s.rows_failed} failed, ${s.rows_waiting} waiting.`,
  ];
  if (s.rows_failed > s.failed_rows.length) {
    lines.push("Failures by kind:", ...s.failure_kinds.map((k) => `- ${k.kind}: ${k.rows} rows (e.g. rows ${k.first_rows.join(", ")})`));
    lines.push(`First ${s.failed_rows.length} failed rows:`);
  } else if (s.failed_rows.length) {
    lines.push("Failed rows:");
  }
  lines.push(...s.failed_rows.map((f) => `- row ${f.row}: ${f.error}`));
  if (s.rows_failed) lines.push("Rows are numbered as lines of the file, with the header as row 1. Fix the failed rows and import just those rows again.");
  return lines.join("\n");
}
