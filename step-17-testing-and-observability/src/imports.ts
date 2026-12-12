import { z } from "zod";
import type { Db } from "./db";
import { withSpan } from "./observability";
import { TenantEnvelopeSchema, tenantEnvelope, type TenantContext } from "./tenant";
import { MAX_LINES } from "./create-order";

/**
 * Bulk order imports, the producer side (step 12, IMPORTS.md).
 *
 * bulk_import_orders checks the CSV's header and size here, records one
 * `imports` row, then puts the rows on the order-imports queue in messages of
 * at most 50 rows and answers at once. The rows themselves are checked by the
 * consumer (src/import-consumer.ts), which reports each bad row with a reason.
 */

/** The columns, in the order every message carries them. unit_price may be left out of the CSV. */
export const COLUMNS = ["order_ref", "order_date", "customer", "product_code", "quantity", "unit_price"] as const;
const REQUIRED = COLUMNS.filter((c) => c !== "unit_price");

/** The CSV travels as text inside the tool call, through the model's context, so it stays small. */
export const MAX_CSV_CHARS = 200_000;
export const MAX_ROWS = 2_000;
/** Rows per queue message. One message is one database transaction in the consumer. */
export const ROWS_PER_MESSAGE = 50;
/** Longer values are cut to one character more than this, so the consumer reports them as too long. */
export const MAX_FIELD = 200;

export const BulkImportInput = z.strictObject({
  csv: z
    .string()
    .min(1)
    .max(MAX_CSV_CHARS)
    .describe(
      `The orders as CSV text, header first: ${COLUMNS.join(",")} (unit_price may be left out or blank). ` +
        "One row per order line; rows with the same order_ref make one order. order_date is YYYY-MM-DD, customer is " +
        "the customer's name and product_code the product's code (such as SR-1001), both as already in the company. " +
        `At most ${MAX_ROWS} rows and ${MAX_CSV_CHARS.toLocaleString("en-US")} characters; split bigger files into several imports.`,
    ),
});
export type BulkImportArgs = z.infer<typeof BulkImportInput>;

export const StartedImport = z.object({
  import_id: z.uuid(),
  rows: z.number().int(),
  orders: z.number().int(),
  batches: z.number().int(),
  status: z.literal("queued"),
});
export type StartedImport = z.infer<typeof StartedImport>;

/** One CSV row as it travels in a message. `problem` is set when the tool already knows the row can't be imported. */
export const ImportRow = z.strictObject({
  row: z.number().int().min(2),
  order_ref: z.string().max(MAX_FIELD + 1),
  order_date: z.string().max(MAX_FIELD + 1),
  customer: z.string().max(MAX_FIELD + 1),
  product_code: z.string().max(MAX_FIELD + 1),
  quantity: z.string().max(MAX_FIELD + 1),
  unit_price: z.string().max(MAX_FIELD + 1),
  problem: z.string().max(300).optional(),
});
export type ImportRow = z.infer<typeof ImportRow>;

/** A queue message: who started the import (the tenant envelope), which import, which batch, and its rows. */
export const ImportMessage = z.strictObject({
  tenant: TenantEnvelopeSchema,
  importId: z.uuid(),
  batch: z.number().int().min(1),
  rows: z.array(ImportRow).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

/** A mistake in the CSV as a whole (header, size). Nothing is recorded or queued; the message says what to fix. */
export class CsvError extends Error {}

/**
 * Splits CSV text into records (RFC 4180): commas, double quotes around fields
 * that hold commas, quotes ("") or line breaks, and CRLF or LF line ends.
 * Blank lines are skipped. Returns each record with its 1-based record number.
 */
export function parseCsv(text: string): { record: number; fields: string[] }[] {
  const out: { record: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let record = 0;
  const endRecord = () => {
    fields.push(field);
    record += 1;
    if (!(fields.length === 1 && fields[0]!.trim() === "")) out.push({ record, fields });
    else record -= 1; // a blank line is not a record
    fields = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRecord();
    } else field += ch;
  }
  if (quoted) throw new CsvError("The CSV has a double quote that is never closed. Check the quotes, then try again. Nothing was imported.");
  if (field !== "" || fields.length) endRecord();
  return out;
}

/** Checks the header and turns each data record into an ImportRow, without judging its values. */
export function prepareRows(text: string): ImportRow[] {
  // A UTF-8 byte order mark from Excel would otherwise stick to the first column name.
  const records = parseCsv(text.replace(/^﻿/, ""));
  if (records.length === 0) throw new CsvError(`The CSV is empty. Send a header (${COLUMNS.join(",")}) and at least one row.`);
  const header = records[0]!.fields.map((h) => h.trim().toLowerCase());
  const unknown = header.filter((h) => !(COLUMNS as readonly string[]).includes(h));
  const missing = REQUIRED.filter((c) => !header.includes(c));
  const repeated = header.filter((h, i) => header.indexOf(h) !== i);
  if (unknown.length || missing.length || repeated.length) {
    const parts = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unknown ${unknown.map((u) => JSON.stringify(u.slice(0, 40))).join(", ")}` : "",
      repeated.length ? `repeated ${repeated.join(", ")}` : "",
    ].filter(Boolean);
    throw new CsvError(
      `The CSV header is not right (${parts.join("; ")}). The first line must name these columns, in any order: ` +
        `${COLUMNS.join(",")} (unit_price is optional). Nothing was imported.`,
    );
  }
  const data = records.slice(1);
  if (data.length === 0) throw new CsvError("The CSV has a header but no rows. Nothing was imported.");
  if (data.length > MAX_ROWS) {
    throw new CsvError(`The CSV has ${data.length} rows; one import takes at most ${MAX_ROWS}. Split it into several imports. Nothing was imported.`);
  }
  const cut = (v: string | undefined) => (v ?? "").trim().slice(0, MAX_FIELD + 1);
  const rows = data.map(({ record, fields }): ImportRow => {
    const at = (c: (typeof COLUMNS)[number]) => (header.includes(c) ? cut(fields[header.indexOf(c)]) : "");
    const row: ImportRow = {
      row: record,
      order_ref: at("order_ref"),
      order_date: at("order_date"),
      customer: at("customer"),
      product_code: at("product_code"),
      quantity: at("quantity"),
      unit_price: at("unit_price"),
    };
    if (fields.length !== header.length) {
      row.problem = `Wrong number of columns: the row has ${fields.length}, the header has ${header.length}. Put quotes around values that contain commas.`;
    }
    return row;
  });
  // An order bigger than create_order allows can't be imported; say so on each of its rows.
  const sizes = new Map<string, number>();
  for (const r of rows) if (r.order_ref) sizes.set(r.order_ref, (sizes.get(r.order_ref) ?? 0) + 1);
  for (const r of rows) {
    const n = sizes.get(r.order_ref) ?? 0;
    if (!r.problem && n > MAX_LINES) r.problem = `Too many lines: order ${r.order_ref} has ${n} lines; the most is ${MAX_LINES}.`;
  }
  return rows;
}

/**
 * Groups rows into messages of at most ROWS_PER_MESSAGE rows, keeping all the
 * rows of one order in the same message (a too-big order, already marked as a
 * problem, may be split). Rows with no order_ref travel on their own.
 */
export function batchRows(rows: ImportRow[]): ImportRow[][] {
  const groups = new Map<string, ImportRow[]>();
  for (const r of rows) {
    const key = r.order_ref ? `ref:${r.order_ref}` : `row:${r.row}`;
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += ROWS_PER_MESSAGE) {
      const piece = group.slice(i, i + ROWS_PER_MESSAGE);
      if (current.length + piece.length > ROWS_PER_MESSAGE) {
        batches.push(current);
        current = [];
      }
      current.push(...piece);
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

/** Records a new import for the caller's company. Runs inside the caller's write transaction. */
export async function recordImport(db: Db, ctx: TenantContext, importId: string, rows: number, batches: number): Promise<void> {
  await db.query("INSERT INTO imports (org_id, import_id, started_by, rows_total, batches_total) VALUES ($1, $2, $3, $4, $5)", [
    ctx.orgId,
    importId,
    ctx.userId,
    rows,
    batches,
  ]);
}

/** Builds every message of an import, each carrying the tenant envelope from the verified context. */
export function importMessages(ctx: TenantContext, importId: string, batches: ImportRow[][]): ImportMessage[] {
  const tenant = tenantEnvelope(ctx);
  return batches.map((rows, i) => ({ tenant, importId, batch: i + 1, rows }));
}

/**
 * Sends the messages. sendBatch takes at most 100 messages and 256 KB per
 * call; a message holds at most 50 rows of at most 201 characters a field
 * (about 60 KB at the very worst), so 4 per call always fits.
 */
export async function sendImportMessages(queue: Queue<ImportMessage>, messages: ImportMessage[]): Promise<void> {
  // Step 17: one span for the whole send, tagged with the request that started it.
  await withSpan("queue.send order-imports", { "messaging.message_count": messages.length, "stockroom.request": messages[0]?.tenant.requestId }, async () => {
    for (let i = 0; i < messages.length; i += 4) {
      await queue.sendBatch(messages.slice(i, i + 4).map((body) => ({ body, contentType: "json" as const })));
    }
  });
}

export const startedImportAsText = (s: StartedImport) =>
  `Import ${s.import_id} started: ${s.rows} rows (${s.orders} orders) queued in ${s.batches} batch${s.batches === 1 ? "" : "es"}. ` +
  "It runs in the background, usually within a minute. Check it with get_import_status; bad rows are reported there with the reason.";
