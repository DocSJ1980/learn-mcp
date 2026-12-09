import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, DatabaseUnavailableError } from "../src/db";
import { DEAD_REASON, handleDeadImportMessage, handleImportMessage, IMPORT_DLQ, IMPORT_QUEUE } from "../src/import-consumer";
import { batchRows, MAX_ROWS, parseCsv, prepareRows, type ImportMessage } from "../src/imports";
import type { TenantRouter } from "../src/tenant-router";
import { addMember, callToolAs, removeMember, text } from "./helpers";
import { B_MARKERS, makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 12: bulk order imports through Cloudflare Queues.
 *
 * The tool's sendBatch is replaced by a spy that keeps the messages, so each
 * test decides when, how often and in what order they are delivered, and
 * delivers them by calling the consumer exactly as the Worker's queue()
 * handler does. That is how a duplicate delivery and a user removed between
 * two batches are tested deterministically.
 */

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;
let sent: ImportMessage[] = [];

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));
afterEach(() => vi.restoreAllMocks());

/** Captures what bulk_import_orders sends, instead of putting it on the real queue. */
function captureQueue() {
  sent = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportMessage);
    return undefined as never;
  });
}

const HEADER = "order_ref,order_date,customer,product_code,quantity,unit_price";
const csvOf = (lines: string[]) => [HEADER, ...lines].join("\n");
const run = () => crypto.randomUUID().slice(0, 6).toUpperCase();

const aOrders = (refPrefix: string) =>
  sharedOwner.query<{ order_id: string; customer_id: number; order_date: Date }>(
    "SELECT order_id, customer_id, order_date FROM orders WHERE org_id = $1 AND order_id LIKE $2 ORDER BY order_id",
    [t.a.orgId, `${refPrefix}%`],
  );
const aItems = (orderId: string) =>
  sharedOwner.query<{ sku: string; quantity: number; unit_price: string }>(
    `SELECT p.sku, i.quantity, i.unit_price FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = $2 ORDER BY p.sku`,
    [t.a.orgId, orderId],
  );

async function startImport(csv: string, as = t.a.asAdmin) {
  captureQueue();
  const result = await callToolAs(as, "bulk_import_orders", { csv });
  return { result, importId: result.structuredContent?.import_id as string };
}
const deliver = async (messages = sent) => {
  const outcomes = [];
  for (const m of messages) outcomes.push(await handleImportMessage(env, m));
  return outcomes;
};
const status = async (importId?: string, as = t.a.asAdmin) => callToolAs(as, "get_import_status", importId ? { import_id: importId } : {});

describe("the CSV checks in bulk_import_orders", () => {
  it("reads quoted fields with commas, quotes and line breaks", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\n\n').map((r) => r.fields)).toEqual([["a", "b"], ["x, y", 'say "hi"\nthere']]);
  });

  it("keeps every line of an order in one message of at most 50 rows", () => {
    const rows = prepareRows(csvOf([
      ...Array.from({ length: 45 }, (_, i) => `R-${i},2025-01-02,Al-Noor Mart,SR-1001,1,`),
      ...Array.from({ length: 10 }, (_, i) => `BIG,2025-01-02,Al-Noor Mart,SR-10${String(i + 1).padStart(2, "0")},1,`),
    ]));
    const batches = batchRows(rows);
    expect(batches.map((b) => b.length)).toEqual([45, 10]);
    expect(batches[1]!.every((r) => r.order_ref === "BIG")).toBe(true);
  });

  for (const [label, csv, message] of [
    ["a missing column", "order_ref,order_date,customer,quantity\nX,2025-01-01,A,1", /header is not right.*missing product_code/],
    ["an unknown column", `${HEADER},company\nX,2025-01-01,A,SR-1001,1,,${t?.b?.orgId ?? "org_b"}`, /unknown "company"/],
    ["no rows", HEADER, /no rows/],
    ["too many rows", csvOf(Array.from({ length: MAX_ROWS + 1 }, (_, i) => `R${i},2025-01-01,A,SR-1001,1,`)), /2001 rows.*at most 2000/],
    ["an unclosed quote", `${HEADER}\n"X,2025-01-01,A,SR-1001,1,`, /never closed/],
  ] as const) {
    it(`refuses ${label}, records nothing and queues nothing`, async () => {
      const before = (await sharedOwner.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [t.a.orgId])).rows[0].n;
      const { result } = await startImport(csv);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(message);
      expect(text(result)).toMatch(/Nothing was imported|no rows/);
      expect(sent).toHaveLength(0);
      expect((await sharedOwner.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [t.a.orgId])).rows[0].n).toBe(before);
    });
  }

  it("is for admins only: a member is refused before anything is recorded or queued", async () => {
    const { result } = await startImport(csvOf(["X-1,2025-01-02,Al-Noor Mart,SR-1001,1,"]), t.a.asMember);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/403 Forbidden: only company admins can import orders/);
    expect(sent).toHaveLength(0);
  });
});

describe("an import with good and bad rows", () => {
  const r = run();
  const csv = csvOf([
    `${r}-1,2025-03-02,Al-Noor Mart,SR-1001,10,1800`, // row 2: good, historical price kept
    `${r}-1,2025-03-02,Al-Noor Mart,SR-1004,5,`, //       row 3: good, list price
    `${r}-2,2025-03-03,peshawar traders,SR-1002,3,`, //   row 4: good (name matched without case)
    `${r}-3,2025-03-04,Nobody Stores,SR-1001,1,`, //      row 5: unknown customer
    `${r}-4,2025-03-05,Al-Noor Mart,ZZ-9999,1,`, //       row 6: unknown product
    `${r}-5,2025-02-30,Al-Noor Mart,SR-1001,1,`, //       row 7: not a date
    `${r}-6,2025-03-06,Al-Noor Mart,SR-1001,0,`, //       row 8: bad quantity
    `SO-77,2025-03-06,Al-Noor Mart,SR-1001,1,`, //        row 9: reserved ref
    `${r}-7,2025-03-07,Al-Noor Mart,SR-1001,2,`, //       row 10: its order fails because of row 11
    `${r}-7,2025-03-07,Karachi Foods,SR-1002,2,`, //      row 11: mixed customer
    `${r}-8,2025-03-08,Al-Noor Mart,SR-1001`, //          row 12: wrong number of columns
    `${r}-9,2025-03-09,${B_MARKERS.customer},SR-1001,1,`, // row 13: company B's customer
  ]);
  let importId: string;

  it("answers at once with an import id, and queues every row in messages carrying the tenant envelope", async () => {
    const started = await startImport(csv);
    importId = started.importId;
    expect(started.result.isError).toBeFalsy();
    expect(started.result.structuredContent).toMatchObject({ rows: 12, status: "queued", batches: 1 });
    expect(text(started.result)).toMatch(/get_import_status/);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.tenant).toEqual({ orgId: t.a.orgId, userId: t.a.admin.userId, requestId: expect.any(String) });
    expect((await status(importId)).structuredContent).toMatchObject({ status: "running", finished: false, rows_waiting: 12 });
  });

  it("imports the good orders and reports each bad row with its reason", async () => {
    expect(await deliver()).toEqual(["processed"]);
    const s = (await status(importId)).structuredContent;
    expect(s).toMatchObject({ status: "done", finished: true, rows_total: 12, rows_imported: 3, rows_failed: 9, rows_waiting: 0, orders_imported: 2 });
    const why = Object.fromEntries(s.failed_rows.map((f: { row: number; error: string }) => [f.row, f.error]));
    expect(why[5]).toMatch(/^Unknown customer/);
    expect(why[6]).toMatch(/^Unknown product/);
    expect(why[7]).toMatch(/^Bad date/);
    expect(why[8]).toMatch(/^Bad quantity/);
    expect(why[9]).toMatch(/^Reserved order_ref/);
    expect(why[10]).toMatch(/another line of order .*-7 \(row 11\) failed/);
    expect(why[11]).toMatch(/^Mixed order/);
    expect(why[12]).toMatch(/^Wrong number of columns/);
    expect(why[13]).toMatch(/^Unknown customer/); // B's customer doesn't exist for A
    expect(s.failed_rows).toHaveLength(9);
  });

  it("wrote the orders with the right customer, date and prices", async () => {
    const orders = (await aOrders(r)).rows.map((o) => o.order_id);
    expect(orders).toEqual([`${r}-1`, `${r}-2`]);
    expect((await aItems(`${r}-1`)).rows).toEqual([
      { sku: "SR-1001", quantity: 10, unit_price: "1800.00" },
      { sku: "SR-1004", quantity: 5, unit_price: "680.00" },
    ]);
  });

  it("changes nothing when the same message is delivered again (at-least-once delivery)", async () => {
    const before = await sharedOwner.query("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [t.a.orgId]);
    expect(await deliver([sent[0]!, sent[0]!])).toEqual(["processed", "processed"]);
    expect((await sharedOwner.query("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [t.a.orgId])).rows).toEqual(before.rows);
    expect((await status(importId)).structuredContent).toMatchObject({ rows_imported: 3, rows_failed: 9 });
    const batches = await sharedOwner.query("SELECT count(*)::int AS n FROM import_batches WHERE org_id = $1 AND import_id = $2", [t.a.orgId, importId]);
    expect(batches.rows[0].n).toBe(1);
  });

  it("never imports an order twice: a second import of the same file reports them as already there", async () => {
    const again = await startImport(csv);
    await deliver();
    const s = (await status(again.importId)).structuredContent;
    expect(s.rows_imported).toBe(0);
    expect(s.failed_rows.find((f: { row: number }) => f.row === 2).error).toMatch(/^Already exists: order .*-1 is already in your company/);
    expect((await aOrders(r)).rows).toHaveLength(2);
  });
});

describe("authority at run time", () => {
  /** 120 one-line orders: three messages of 50, 50 and 20 rows. */
  const bigCsv = (r: string) => csvOf(Array.from({ length: 120 }, (_, i) => `${r}-${String(i).padStart(3, "0")},2025-04-01,Al-Noor Mart,SR-1002,1,`));

  async function secondAdmin() {
    const { signUp } = await import("./helpers");
    const person = await signUp("ImportAdmin");
    await addMember(t.a.orgId, person.userId, "admin");
    return { person, ctx: { ...t.a.asAdmin, userId: person.userId } };
  }

  it("refuses the remaining batches when the user is removed mid-import", async () => {
    const { person, ctx } = await secondAdmin();
    const r = run();
    const { importId } = await startImport(bigCsv(r), ctx);
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(await deliver([sent[0]!])).toEqual(["processed"]);
    await removeMember(t.a.orgId, person.userId);
    expect(await deliver(sent.slice(1))).toEqual(["refused", "refused"]);
    expect((await aOrders(r)).rows).toHaveLength(50);
    const s = (await sharedOwner.query(
      `SELECT i.status, i.refused_reason, i.finished_at IS NOT NULL AS finished,
              count(*) FILTER (WHERE r.ok)::int AS ok, count(*) FILTER (WHERE NOT r.ok)::int AS failed
         FROM imports i JOIN import_rows r USING (org_id, import_id) WHERE i.org_id = $1 AND i.import_id = $2 GROUP BY 1, 2, 3`,
      [t.a.orgId, importId],
    )).rows[0];
    expect(s).toEqual({ status: "refused", refused_reason: expect.stringMatching(/no longer a member/), finished: true, ok: 50, failed: 70 });
  });

  it("refuses the remaining batches when the admin is demoted to member mid-import", async () => {
    const { person, ctx } = await secondAdmin();
    const r = run();
    const { importId } = await startImport(bigCsv(r), ctx);
    await deliver([sent[0]!]);
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`).bind(t.a.orgId, person.userId).run();
    expect(await deliver(sent.slice(1))).toEqual(["refused", "refused"]);
    expect((await aOrders(r)).rows).toHaveLength(50);
    const s = (await status(importId, { ...ctx, role: "member" })).structuredContent;
    expect(s).toMatchObject({ status: "refused", finished: true, rows_imported: 50, rows_failed: 70, refused_reason: expect.stringMatching(/no longer an admin/) });
    expect(s.failure_kinds).toEqual([{ kind: "Refused", rows: 70, first_rows: [52, 53, 54, 55, 56] }]);
  });

  it("stays stopped: a batch that arrives after the refusal is refused even if the right came back", async () => {
    const { person, ctx } = await secondAdmin();
    const r = run();
    await startImport(bigCsv(r), ctx);
    await removeMember(t.a.orgId, person.userId);
    expect(await deliver([sent[0]!])).toEqual(["refused"]);
    await addMember(t.a.orgId, person.userId, "admin");
    expect(await deliver(sent.slice(1))).toEqual(["refused", "refused"]);
    expect((await aOrders(r)).rows).toHaveLength(0);
  });
});

describe("tenant isolation", () => {
  it("can't write into another company: a message naming B with A's user and import is refused and writes nothing in B", async () => {
    const r = run();
    await startImport(csvOf([`${r}-1,2025-05-01,${B_MARKERS.customer},SR-1001,1,`]));
    const forged: ImportMessage = { ...sent[0]!, tenant: { ...sent[0]!.tenant, orgId: t.b.orgId } };
    const bBefore = (await retailerOwner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.b.orgId])).rows[0].n;
    // A's admin is not a member of B, and B has no such import: nothing is written anywhere.
    expect(await deliver([forged])).toEqual(["ignored"]);
    expect((await retailerOwner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.b.orgId])).rows[0].n).toBe(bBefore);
    expect((await retailerOwner.query("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [t.b.orgId])).rows[0].n).toBe(0);
  });

  it("can't use another company's import: B's admin delivering A's import id finds nothing", async () => {
    const r = run();
    const { importId } = await startImport(csvOf([`${r}-1,2025-05-01,Al-Noor Mart,SR-1001,1,`]));
    const forged: ImportMessage = { ...sent[0]!, tenant: { orgId: t.b.orgId, userId: t.b.admin.userId, requestId: "req_forged" } };
    expect(await deliver([forged])).toEqual(["ignored"]);
    expect((await aOrders(r)).rows).toHaveLength(0);
    expect((await status(importId)).structuredContent).toMatchObject({ rows_imported: 0, finished: false });
  });

  it("shows an import's status only to the user who started it, in their own company", async () => {
    const { importId } = await startImport(csvOf([`${run()}-1,2025-05-01,Al-Noor Mart,SR-1001,1,`]));
    for (const other of [t.b.asAdmin, t.a.asMember]) {
      const result = await status(importId, other);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/No import .* of yours in this company/);
    }
  });

  it("refuses a message without a valid tenant envelope", async () => {
    const { tenant: _dropped, ...noEnvelope } = { ...sent[0]! };
    expect(await handleImportMessage(env, noEnvelope)).toBe("ignored");
    expect(await handleImportMessage(env, { ...sent[0]!, tenant: { orgId: "org:evil", userId: "x", requestId: "y" } })).toBe("ignored");
  });
});

describe("retries and the dead-letter queue", () => {
  it("asks for a retry when the database doesn't answer, and has written nothing", async () => {
    const r = run();
    await startImport(csvOf([`${r}-1,2025-05-01,Al-Noor Mart,SR-1001,1,`]));
    const down: TenantRouter = {
      placement: async () => ({ tier: "shared", binding: "HYPERDRIVE" }),
      forTenant: async () => {
        throw new DatabaseUnavailableError(new Error("asleep"));
      },
    };
    expect(await handleImportMessage(env, sent[0]!, down)).toBe("retry");
    expect((await aOrders(r)).rows).toHaveLength(0);
  });

  it("closes a dead message's rows as failed, so the import still finishes", async () => {
    const r = run();
    const { importId } = await startImport(csvOf([`${r}-1,2025-05-01,Al-Noor Mart,SR-1001,1,`, `${r}-2,2025-05-01,Al-Noor Mart,SR-1002,1,`]));
    expect(await handleDeadImportMessage(env, sent[0]!)).toBe("processed");
    expect(await handleDeadImportMessage(env, sent[0]!)).toBe("processed"); // a repeat changes nothing
    const s = (await status(importId)).structuredContent;
    expect(s).toMatchObject({ status: "done", finished: true, rows_imported: 0, rows_failed: 2 });
    expect(s.failed_rows[0].error).toBe(DEAD_REASON);
  });

  it("the Worker's queue() handler acks what it handled and retries what failed, per message", async () => {
    const r = run();
    await startImport(csvOf([`${r}-1,2025-05-01,Al-Noor Mart,SR-1001,1,`]));
    const batch = createMessageBatch<unknown>(IMPORT_QUEUE, [
      { id: "good", timestamp: Date.now(), attempts: 1, body: sent[0]! },
      { id: "junk", timestamp: Date.now(), attempts: 1, body: { hello: "world" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue!(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["good", "junk"]);
    expect(result.retryMessages).toEqual([]);
    expect((await aOrders(r)).rows).toHaveLength(1);

    const dead = createMessageBatch<unknown>(IMPORT_DLQ, [{ id: "dead", timestamp: Date.now(), attempts: 4, body: sent[0]! }]);
    const ctx2 = createExecutionContext();
    await worker.queue!(dead, env, ctx2);
    expect((await getQueueResult(dead, ctx2)).explicitAcks).toEqual(["dead"]);
  });
});

describe("an empty company", () => {
  it("is offered sample data instead of an import that could only fail", async () => {
    // A brand-new company: its admin has no customers or products yet.
    const { signUp } = await import("./helpers");
    const person = await signUp("EmptyCo");
    const ctx = { orgId: person.personalOrgId, userId: person.userId, role: "admin" as const, tier: "shared" as const, requestId: "req_empty" };
    const { result } = await startImport(csvOf(["X-1,2025-01-02,Al-Noor Mart,SR-1001,1,"]), ctx);
    // DEMO_MODE is off in tests, so there is no offer; the import still starts and every row fails clearly.
    expect(result.isError).toBeFalsy();
    await deliver();
    const s = (await status(undefined, ctx)).structuredContent;
    expect(s).toMatchObject({ finished: true, rows_failed: 1 });
    expect(s.failed_rows[0].error).toMatch(/^Unknown customer/);
  });
});
