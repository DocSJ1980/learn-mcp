import type { Db } from "./db";
import { MAX_LINES, MAX_QUANTITY, todayInPakistan } from "./create-order";
import { ImportMessage, type ImportRow } from "./imports";
import { resolveEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { createTenantRouter, type TenantRouter } from "./tenant-router";

/**
 * Bulk order imports, the consumer side (step 12, IMPORTS.md).
 *
 * The Worker's queue() handler (src/index.ts) passes each batch of messages
 * here. For every message, before touching data:
 * 1. its shape is checked (a malformed message is logged and dropped);
 * 2. the tenant envelope is resolved again: the user who started the import
 *    must still be a member of that company, and still an admin, right now;
 * 3. the import must belong to that company and that user.
 * Then the rows are written through the tenant router, so row-level security
 * applies, in one transaction per message.
 *
 * Delivery is at least once. Each CSV row gets an import_rows entry in the
 * same transaction as its order, keyed (import, row number), so a message that
 * arrives again finds its rows done and changes nothing.
 */

/** What a message handler decided. "retry" leaves the message for another delivery. */
export type Outcome = "processed" | "refused" | "ignored" | "retry";

type Log = (event: string, fields: Record<string, unknown>) => void;
const log: Log = (event, fields) => console.log(JSON.stringify({ event, ...fields }));

const errorFields = (error: unknown) => ({
  kind: error instanceof Error ? error.name : typeof error,
  code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : null,
});

/** The reason recorded on every row a dead message carried. */
export const DEAD_REASON = "Not processed: the import service failed 4 times on this part of the file (the database may have been unavailable). Import these rows again.";

/**
 * A context for writing as the company when the user who started the import
 * can't be used (they were removed): only to record that the import was
 * refused, never to import anything. The tier comes from the catalog.
 */
async function serviceContext(router: TenantRouter, envelope: TenantEnvelope): Promise<TenantContext> {
  const { tier } = await router.placement(envelope.orgId);
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier, requestId: envelope.requestId };
}

/** Locks the import row (so batches of one import are counted one at a time) and checks it is this company's and this user's. */
async function lockImport(db: Db, msg: ImportMessage): Promise<{ status: string; refused_reason: string | null } | null> {
  const { rows } = await db.query<{ status: string; refused_reason: string | null; started_by: string }>(
    "SELECT status, refused_reason, started_by FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE",
    [msg.tenant.orgId, msg.importId],
  );
  const row = rows[0];
  if (!row || row.started_by !== msg.tenant.userId) return null;
  return row;
}

/** Rows of this message that already have an import_rows entry: done by an earlier delivery. */
async function doneRows(db: Db, msg: ImportMessage): Promise<Set<number>> {
  const { rows } = await db.query<{ row_no: number }>(
    "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
    [msg.tenant.orgId, msg.importId, msg.rows.map((r) => r.row)],
  );
  return new Set(rows.map((r) => r.row_no));
}

async function failRows(db: Db, msg: ImportMessage, failures: { row: number; error: string }[]): Promise<void> {
  if (!failures.length) return;
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_no, ok, error)
     SELECT $1, $2, f.row_no, false, f.error FROM unnest($3::int[], $4::text[]) AS f(row_no, error)
     ON CONFLICT DO NOTHING`,
    [msg.tenant.orgId, msg.importId, failures.map((f) => f.row), failures.map((f) => f.error)],
  );
}

/** Records the batch as dealt with, then closes the import if every batch now is. */
async function closeBatch(db: Db, msg: ImportMessage, outcome: "processed" | "refused" | "dead"): Promise<void> {
  await db.query(
    "INSERT INTO import_batches (org_id, import_id, batch_no, outcome) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    [msg.tenant.orgId, msg.importId, msg.batch, outcome],
  );
  await db.query(
    `UPDATE imports i SET status = CASE WHEN i.status = 'queued' THEN 'done' ELSE i.status END, finished_at = now()
      WHERE i.org_id = $1 AND i.import_id = $2 AND i.finished_at IS NULL
        AND (SELECT count(*) FROM import_batches b WHERE b.org_id = i.org_id AND b.import_id = i.import_id) >= i.batches_total`,
    [msg.tenant.orgId, msg.importId],
  );
}

/** Marks the import refused (keeping the first reason), and every row of this message not yet done. */
async function refuseBatch(db: Db, msg: ImportMessage, reason: string): Promise<void> {
  await db.query(
    "UPDATE imports SET status = 'refused', refused_reason = coalesce(refused_reason, $3) WHERE org_id = $1 AND import_id = $2 AND status <> 'refused'",
    [msg.tenant.orgId, msg.importId, reason],
  );
  const done = await doneRows(db, msg);
  await failRows(
    db,
    msg,
    msg.rows.filter((r) => !done.has(r.row)).map((r) => ({ row: r.row, error: `Refused: ${reason}` })),
  );
  await closeBatch(db, msg, "refused");
}

// ---------------------------------------------------------------------------
// Checking and writing rows
// ---------------------------------------------------------------------------

const ORDER_REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,39}$/;
const PRICE = /^\d{1,9}(\.\d{1,2})?$/;
const QUANTITY = /^\d{1,7}$/;
const show = (v: string) => JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v);

/** A row's own mistakes, checked without the database. null when the row looks right. */
export function rowProblem(r: ImportRow, today = todayInPakistan()): string | null {
  if (r.problem) return r.problem;
  for (const [name, value] of Object.entries({ order_ref: r.order_ref, order_date: r.order_date, customer: r.customer, product_code: r.product_code, quantity: r.quantity, unit_price: r.unit_price })) {
    if (value.length > 200) return `Value too long: ${name} is longer than 200 characters.`;
  }
  if (!r.order_ref) return "Missing value: order_ref is empty.";
  if (!ORDER_REF.test(r.order_ref)) return `Bad order_ref: ${show(r.order_ref)}. Use up to 40 letters, digits, '.', '_', '/' or '-'.`;
  if (/^SO-\d+$/i.test(r.order_ref)) return `Reserved order_ref: ${show(r.order_ref)}. SO-numbers are given to orders made in Stockroom; use your own reference.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.order_date) || Number.isNaN(Date.parse(`${r.order_date}T00:00:00Z`)) || new Date(`${r.order_date}T00:00:00Z`).toISOString().slice(0, 10) !== r.order_date) {
    return `Bad date: ${show(r.order_date)} is not a date in YYYY-MM-DD form.`;
  }
  if (r.order_date > today) return `Bad date: ${r.order_date} is in the future (today is ${today}).`;
  if (r.order_date < "2000-01-01") return `Bad date: ${r.order_date} is before 2000.`;
  if (!r.customer) return "Missing value: customer is empty.";
  if (!r.product_code) return "Missing value: product_code is empty.";
  if (!QUANTITY.test(r.quantity) || Number(r.quantity) < 1 || Number(r.quantity) > MAX_QUANTITY) {
    return `Bad quantity: ${show(r.quantity)}. Use a whole number from 1 to ${MAX_QUANTITY}.`;
  }
  if (r.unit_price && !PRICE.test(r.unit_price)) return `Bad unit_price: ${show(r.unit_price)}. Use a number such as 1850 or 1850.50, or leave it blank for the list price.`;
  return null;
}

/** Checks one order (all its rows) against the company's data and writes it. Returns per-row failures, empty when written. */
async function writeOrder(db: Db, orgId: string, importId: string, rows: ImportRow[]): Promise<{ row: number; error: string }[]> {
  const ref = rows[0]!.order_ref;
  const others = (bad: ImportRow, why: string) =>
    rows.map((r) => ({ row: r.row, error: r === bad ? why : `Order not imported: another line of order ${ref} (row ${bad.row}) failed.` }));

  const first = rows[0]!;
  for (const r of rows) {
    if (r.order_date !== first.order_date) return others(r, `Mixed order: row ${r.row} has date ${r.order_date}, but order ${ref} starts with ${first.order_date}. Every line of an order needs the same date.`);
    if (r.customer.toLowerCase() !== first.customer.toLowerCase()) return others(r, `Mixed order: row ${r.row} names customer ${show(r.customer)}, but order ${ref} is for ${show(first.customer)}.`);
  }
  if (rows.length > MAX_LINES) return others(rows[MAX_LINES]!, `Too many lines: order ${ref} has ${rows.length} lines; the most is ${MAX_LINES}.`);
  const codes = rows.map((r) => r.product_code.toUpperCase());
  const dup = rows.find((r, i) => codes.indexOf(codes[i]!) !== i);
  if (dup) return others(dup, `Repeated product: ${dup.product_code} appears twice in order ${ref}. Put it on one line and add up the quantity.`);

  const customer = await db.query<{ customer_id: number }>(
    "SELECT customer_id FROM customers WHERE org_id = $1 AND lower(name) = lower($2) ORDER BY customer_id LIMIT 2",
    [orgId, first.customer],
  );
  if (customer.rowCount === 0) return others(first, `Unknown customer: no customer named ${show(first.customer)} in your company. Add the customer first, or fix the name.`);
  if (customer.rowCount! > 1) return others(first, `Unclear customer: more than one customer is named ${show(first.customer)}.`);

  const products = await db.query<{ product_id: number; sku: string; list_price: string }>(
    "SELECT product_id, sku, list_price FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) FOR SHARE",
    [orgId, codes],
  );
  const bySku = new Map(products.rows.map((p) => [p.sku, p]));
  const unknown = rows.find((r) => !bySku.has(r.product_code.toUpperCase()));
  if (unknown) return others(unknown, `Unknown product: no product with code ${show(unknown.product_code)} in your company.`);

  const exists = await db.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2", [orgId, ref]);
  if (exists.rowCount) return others(first, `Already exists: order ${ref} is already in your company, so it was not imported again.`);

  await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)", [
    orgId,
    ref,
    customer.rows[0]!.customer_id,
    first.order_date,
  ]);
  const lines = rows.map((r) => {
    const p = bySku.get(r.product_code.toUpperCase())!;
    return { product_id: p.product_id, quantity: Number(r.quantity), unit_price: r.unit_price || p.list_price };
  });
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, l.product_id, l.quantity, l.unit_price FROM unnest($3::int[], $4::int[], $5::numeric[]) AS l(product_id, quantity, unit_price)`,
    [orgId, ref, lines.map((l) => l.product_id), lines.map((l) => l.quantity), lines.map((l) => l.unit_price)],
  );
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_no, ok, order_id)
     SELECT $1, $2, r, true, $3 FROM unnest($4::int[]) AS r`,
    [orgId, importId, ref, rows.map((r) => r.row)],
  );
  return [];
}

/** Writes every row of the message that isn't done yet: each order in its own savepoint, failures recorded. */
async function importBatch(db: Db, msg: ImportMessage): Promise<void> {
  const done = await doneRows(db, msg);
  const todo = msg.rows.filter((r) => !done.has(r.row));
  const failures: { row: number; error: string }[] = [];
  const orders = new Map<string, ImportRow[]>();
  for (const r of todo) {
    const problem = rowProblem(r);
    if (problem) {
      failures.push({ row: r.row, error: problem });
      continue;
    }
    const group = orders.get(r.order_ref);
    if (group) group.push(r);
    else orders.set(r.order_ref, [r]);
  }
  // A row that failed its own checks takes its whole order down with it: an
  // order is imported whole or not at all.
  const failedRefs = new Map(failures.map((f) => [todo.find((r) => r.row === f.row)!.order_ref, f.row]));
  for (const [ref, rows] of orders) {
    const badRow = failedRefs.get(ref);
    if (badRow !== undefined) {
      for (const r of rows) failures.push({ row: r.row, error: `Order not imported: another line of order ${ref} (row ${badRow}) failed.` });
      continue;
    }
    // A savepoint per order: if an insert fails (say, two imports race for the
    // same order_ref), only this order is undone and recorded as failed.
    await db.query("SAVEPOINT one_order");
    try {
      const failed = await writeOrder(db, msg.tenant.orgId, msg.importId, rows);
      if (failed.length) {
        await db.query("ROLLBACK TO SAVEPOINT one_order");
        failures.push(...failed);
      } else {
        await db.query("RELEASE SAVEPOINT one_order");
      }
    } catch (error) {
      await db.query("ROLLBACK TO SAVEPOINT one_order");
      // A constraint the checks above didn't catch is the row's problem, not a
      // reason to retry: unique_violation (another import took this order_ref
      // first), check or foreign-key violations. Anything else retries.
      const code = (error as { code?: string }).code;
      if (code === "23505" || code === "23514" || code === "23503" || code === "22003") {
        for (const r of rows) failures.push({ row: r.row, error: `Not imported: order ${ref} could not be saved (it may already exist, or a value is out of range).` });
      } else throw error;
    }
  }
  await failRows(db, msg, failures);
  await closeBatch(db, msg, "processed");
}

/** Who may import orders. Checked again for every message, from the role in D1 now. */
const mayImport = (ctx: TenantContext) => ctx.role === "admin";

/**
 * Handles one message from the order-imports queue. Returns what to do with
 * it; the caller acks or retries. Throws nothing: an unexpected error is
 * logged and becomes "retry".
 */
export async function handleImportMessage(env: Env, body: unknown, router: TenantRouter = createTenantRouter(env)): Promise<Outcome> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) {
    // Can't be tied to a company, so nothing can be recorded. Retrying won't fix it.
    log("import_message_invalid", {});
    return "ignored";
  }
  const msg = parsed.data;
  const ids = { org: msg.tenant.orgId, user: msg.tenant.userId, request: msg.tenant.requestId, import: msg.importId, batch: msg.batch };
  try {
    // Authority at run time: who the user is NOW, not when they started the import.
    const who = await resolveEnvelope(env.DB, msg.tenant, async (orgId) => (await router.placement(orgId)).tier);
    let refusal: string | null = null;
    let ctx: TenantContext;
    if (!who.ok) {
      refusal = "the user who started this import is no longer a member of the company.";
      ctx = await serviceContext(router, msg.tenant);
    } else {
      ctx = who.tenant;
      if (!mayImport(ctx)) refusal = "the user who started this import is no longer an admin of the company.";
    }
    const outcome = await router.forTenant(
      ctx,
      async (db): Promise<Outcome> => {
        const imp = await lockImport(db, msg);
        if (!imp) return "ignored"; // not this company's import, or not this user's
        if (refusal) {
          await refuseBatch(db, msg, refusal);
          return "refused";
        }
        if (imp.status === "refused") {
          await refuseBatch(db, msg, imp.refused_reason ?? "the import was stopped.");
          return "refused";
        }
        await importBatch(db, msg);
        return "processed";
      },
      { readOnly: false },
    );
    log(outcome === "ignored" ? "import_message_ignored" : `import_batch_${outcome}`, ids);
    return outcome;
  } catch (error) {
    log("import_batch_failed", { ...ids, ...errorFields(error) });
    return "retry";
  }
}

/**
 * Handles one message from the dead-letter queue: a message that failed every
 * retry. Its rows that aren't done are recorded as failed and its batch is
 * closed, so the import finishes. This only records what happened, as the
 * service itself; it imports nothing, so it needs no user's authority.
 */
export async function handleDeadImportMessage(env: Env, body: unknown, router: TenantRouter = createTenantRouter(env)): Promise<Outcome> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) {
    log("import_dead_message_invalid", {});
    return "ignored";
  }
  const msg = parsed.data;
  const ids = { org: msg.tenant.orgId, user: msg.tenant.userId, request: msg.tenant.requestId, import: msg.importId, batch: msg.batch, actor: "service" };
  try {
    const ctx = await serviceContext(router, msg.tenant);
    const outcome = await router.forTenant(
      ctx,
      async (db): Promise<Outcome> => {
        if (!(await lockImport(db, msg))) return "ignored";
        const done = await doneRows(db, msg);
        await failRows(db, msg, msg.rows.filter((r) => !done.has(r.row)).map((r) => ({ row: r.row, error: DEAD_REASON })));
        await closeBatch(db, msg, "dead");
        return "processed";
      },
      { readOnly: false },
    );
    log(outcome === "ignored" ? "import_dead_message_ignored" : "import_batch_dead", ids);
    return outcome;
  } catch (error) {
    log("import_dead_batch_failed", { ...ids, ...errorFields(error) });
    return "retry";
  }
}

/** The queue names, from cloudflare.config.ts. The handler tells the two queues apart by name. */
export const IMPORT_QUEUE = "learn-mcp-step-17-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-17-order-imports-dlq";

/** Seconds before a failed message is tried again: longer each time, so a waking database has time. */
export const retryDelay = (attempts: number) => Math.min(30 * attempts, 300);

/** The Worker's queue() handler: one outcome per message, acked or retried on its own. */
export async function consumeImports(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const dead = batch.queue === IMPORT_DLQ;
  if (!dead && batch.queue !== IMPORT_QUEUE) {
    log("queue_unknown", { queue: batch.queue });
    batch.retryAll();
    return;
  }
  // One router per batch: its placement memo is shared by this batch's
  // messages only, and never outlives this invocation.
  const router = createTenantRouter(env);
  // One message at a time: messages of the same import wait on the same row
  // lock anyway, and max_concurrency already runs two batches side by side.
  for (const message of batch.messages) {
    const outcome = dead ? await handleDeadImportMessage(env, message.body, router) : await handleImportMessage(env, message.body, router);
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}
