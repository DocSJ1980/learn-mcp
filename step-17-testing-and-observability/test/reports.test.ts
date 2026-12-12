import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { mergePages, newReportId, PAGE_SIZE, readPage, yearPeriod, type PageKey, type PageTotals } from "../src/sales-report";
import { addMember, callToolAs, removeMember, signUp, text } from "./helpers";
import { makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 13: year-end sales reports as a Cloudflare Workflow (REPORTS.md).
 *
 * The runs are real: generate_sales_report creates an instance of
 * SalesReportWorkflow in the local Workers runtime, and its steps read and
 * write the run's own local Postgres through the tenant router. The
 * introspector (cloudflare:test) watches each run and, where a test needs it,
 * makes a step fail, drops the retry delays or times the approval wait out.
 */

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));

type Ctx = TwoTenants["a"]["asAdmin"];
const YEAR = 2025; // the sample data's year

async function start(as: Ctx, year = YEAR): Promise<string> {
  const result = await callToolAs(as, "generate_sales_report", { year });
  expect(result.isError, text(result)).toBeFalsy();
  return result.structuredContent.report_id as string;
}
const status = (as: Ctx, reportId?: string) => callToolAs(as, "get_report_status", reportId ? { report_id: reportId } : {});
const approve = (as: Ctx, reportId: string) => callToolAs(as, "approve_report", { report_id: reportId });
const row = async (db: Client, orgId: string, reportId: string) =>
  (await db.query("SELECT * FROM reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0];

/** The year's revenue and order count, added up independently of the Workflow. */
async function yearTotals(db: Client, orgId: string) {
  const { rows } = await db.query<{ revenue: number; orders: number }>(
    `SELECT round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue, count(DISTINCT o.order_id)::int AS orders
       FROM orders o JOIN order_items i USING (org_id, order_id)
      WHERE o.org_id = $1 AND extract(year FROM o.order_date) = $2`,
    [orgId, YEAR],
  );
  return rows[0]!;
}

/** A second admin of company A, so a test can demote or remove them without touching the fixture's admin. */
async function secondAdmin(label: string) {
  const person = await signUp(label);
  await addMember(t.a.orgId, person.userId, "admin");
  return { person, ctx: { ...t.a.asAdmin, userId: person.userId } };
}
const demote = (orgId: string, userId: string) =>
  env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).run();

describe("a report from start to published", () => {
  it("starts at once, builds in steps, waits for approval, and publishes when an admin approves", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // A member may start a report; only an admin may approve it.
    const id = await start(t.a.asMember);
    expect(id).toMatch(/^rpt_[0-9a-f]{32}$/);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });

    const waiting = (await status(t.a.asMember, id)).structuredContent;
    const expected = await yearTotals(sharedOwner, t.a.orgId);
    expect(waiting).toMatchObject({ report_id: id, year: YEAR, status: "awaiting_approval", current_step: "waiting for an admin to approve" });
    expect(waiting.summary).toMatchObject({ revenue: expected.revenue, orders: expected.orders });
    expect(waiting.summary.months).toHaveLength(12);
    expect(waiting.summary.top_product.name).toBeTruthy();
    // The status never carries the raw pages.
    expect(JSON.stringify(waiting).length).toBeLessThan(4_000);

    const refused = await approve(t.a.asMember, id);
    expect(text(refused)).toMatch(/403 Forbidden: only company admins can approve reports/);

    const ok = await approve(t.a.asAdmin, id);
    expect(ok.structuredContent).toEqual({ report_id: id, status: "approval_sent" });
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "published", report_id: id });

    const done = (await status(t.a.asAdmin, id)).structuredContent;
    expect(done).toMatchObject({ status: "published", current_step: "published", reason: null });
    expect(done.published_at).toBeTruthy();
    expect(await row(sharedOwner, t.a.orgId, id)).toMatchObject({ approved_by: t.a.admin.userId, started_by: t.a.member.userId });

    // Approving again changes nothing.
    expect(text(await approve(t.a.asAdmin, id))).toMatch(/is published, so there is nothing to approve/);
  });

  it("says a report that is still being built can't be approved yet", async () => {
    const id = newReportId();
    await sharedOwner.query("INSERT INTO reports (org_id, report_id, started_by, year, period_start, period_end) VALUES ($1, $2, $3, $4, make_date($4, 1, 1), make_date($4, 12, 1))", [t.a.orgId, id, t.a.admin.userId, YEAR]);
    expect(text(await approve(t.a.asAdmin, id))).toMatch(/still being built, so it can't be approved yet/);
    // Its run doesn't exist; the status tool still answers from the row.
    expect((await status(t.a.asAdmin, id)).structuredContent).toMatchObject({ status: "running" });
  });

  it("refuses a malformed report id at the schema", async () => {
    const result = await callToolAs(t.a.asAdmin, "get_report_status", { report_id: "../org_b" });
    expect(result.isError).toBe(true);
  });
});

describe("retries and failures", () => {
  it("retries a failed step and carries on from the saved steps", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      // The first read fails twice (say Neon is waking up); the third try works.
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 2);
    });
    const id = await start(t.a.asAdmin);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });
    expect((await status(t.a.asAdmin, id)).structuredContent).toMatchObject({ status: "awaiting_approval" });
  });

  it("marks the report failed, with the step and what to do, when a step keeps failing", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 5);
    });
    const id = await start(t.a.asAdmin);
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "failed", report_id: id });
    const s = (await status(t.a.asAdmin, id)).structuredContent;
    expect(s).toMatchObject({ status: "failed", summary: null });
    expect(s.reason).toMatch(/"read orders page 1" kept failing.*Nothing was published/);
    expect(s.next).toMatch(/generate_sales_report/);
  });

  it("expires the report when nobody approves it in time", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.forceEventTimeout({ name: "wait for approval" }));
    const id = await start(t.a.asAdmin);
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "expired", report_id: id });
    expect((await status(t.a.asAdmin, id)).structuredContent).toMatchObject({ status: "expired", reason: expect.stringMatching(/Nobody approved/) });
  });
});

describe("tenant isolation", () => {
  it("keeps each company's runs to itself: status and approval refuse another company's report", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const aId = await start(t.a.asAdmin);
    const bId = await start(t.b.asAdmin);
    for (const run of await runs.get()) await run.waitForStepResult({ name: "save report" });

    // Each report row lives in its own company's database, under its own company.
    expect(await row(sharedOwner, t.a.orgId, aId)).toMatchObject({ started_by: t.a.admin.userId });
    expect(await row(retailerOwner, t.b.orgId, bId)).toMatchObject({ started_by: t.b.admin.userId });
    expect((await sharedOwner.query("SELECT 1 FROM reports WHERE report_id = $1", [bId])).rowCount).toBe(0);

    // B's admin knows A's report id, and still finds nothing.
    for (const result of [await status(t.b.asAdmin, aId), await approve(t.b.asAdmin, aId)]) {
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(`No report ${aId} in your company`);
    }
    // B's "latest report" is B's own.
    expect((await status(t.b.asAdmin)).structuredContent.report_id).toBe(bId);
    // A's report is untouched and still waiting.
    expect(await row(sharedOwner, t.a.orgId, aId)).toMatchObject({ status: "awaiting_approval", approved_by: null });
    // B's totals are B's: its marker order (2026) is not in a 2025 report, and A's totals match A's data.
    expect((await status(t.a.asAdmin, aId)).structuredContent.summary.revenue).toBe((await yearTotals(sharedOwner, t.a.orgId)).revenue);
  });

  it("refuses an argument that names another company", async () => {
    const result = await callToolAs(t.a.asAdmin, "generate_sales_report", { year: YEAR, org_id: t.b.orgId });
    expect(result.isError).toBe(true);
  });
});

describe("authority at run time", () => {
  it("does not publish when the approver is demoted between approving and the publish step", async () => {
    const { person, ctx } = await secondAdmin("ReportApprover");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // The publish step's first try fails, so it runs again 10 seconds later.
    // The demotion lands in that gap: after the approval, before the publish.
    await runs.modifyAll((m) => m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1));
    const id = await start(t.a.asAdmin);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });

    expect((await approve(ctx, id)).structuredContent).toEqual({ report_id: id, status: "approval_sent" });
    await demote(t.a.orgId, person.userId);

    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "refused", report_id: id });
    const s = (await status(t.a.asAdmin, id)).structuredContent;
    expect(s).toMatchObject({ status: "refused", published_at: null, reason: expect.stringMatching(/Not published: the person who approved it is no longer an admin/) });
  }, 30_000);

  it("does not publish when the approver is removed before the publish step", async () => {
    const { person, ctx } = await secondAdmin("RemovedApprover");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1));
    const id = await start(t.a.asAdmin);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });
    await approve(ctx, id);
    await removeMember(t.a.orgId, person.userId);
    await run!.waitForStatus("complete");
    expect((await status(t.a.asAdmin, id)).structuredContent).toMatchObject({ status: "refused", reason: expect.stringMatching(/no longer a member/) });
  }, 30_000);

  it("stops the run when the person who started it is removed partway", async () => {
    const { person, ctx } = await secondAdmin("RemovedStarter");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // The first read fails once; the removal lands before its retry.
    await runs.modifyAll((m) => m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 1));
    const id = await start(ctx);
    await removeMember(t.a.orgId, person.userId);
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "refused", report_id: id });
    expect((await status(t.a.asAdmin, id)).structuredContent).toMatchObject({
      status: "refused",
      summary: null,
      reason: expect.stringMatching(/person who started it is no longer a member/),
    });
  }, 30_000);
});

describe("reading in pages and adding up", () => {
  it("reads a year page by page with no order missed or counted twice", async () => {
    const pages: PageTotals[] = [];
    let after: PageKey | null = null;
    // A page of 7 orders, so the sample year takes many pages.
    do {
      const page: PageTotals = await sharedOwner.query("BEGIN").then(async () => {
        await sharedOwner.query("SELECT set_config('app.tenant_id', $1, true)", [t.a.orgId]);
        const p = await readPage(sharedOwner, t.a.orgId, yearPeriod(YEAR), after, 7);
        await sharedOwner.query("COMMIT");
        return p;
      });
      pages.push(page);
      after = page.next;
    } while (after);
    expect(pages.length).toBeGreaterThan(2);
    const totals = mergePages(yearPeriod(YEAR), pages);
    const expected = await yearTotals(sharedOwner, t.a.orgId);
    expect(totals).toMatchObject({ orders: expected.orders, revenue: expected.revenue, truncated: false });
    expect(totals.months.reduce((s, m) => s + m.orders, 0)).toBe(expected.orders);
    expect(PAGE_SIZE).toBe(200);
  });

  it("lists the top 10 by revenue and adds the rest up as others", () => {
    const page = (ids: number[]): PageTotals => ({
      orders: ids.length,
      lines: ids.length,
      revenue: ids.reduce((s, i) => s + i * 100, 0),
      months: [{ year: YEAR, month: 1, revenue: ids.reduce((s, i) => s + i * 100, 0), orders: ids.length }],
      products: ids.map((i) => ({ product_id: i, name: `P${i}`, revenue: i * 100, quantity: 1 })),
      customers: ids.map((i) => ({ customer_id: i, name: `C${i}`, revenue: i * 100, orders: 1 })),
      next: null,
    });
    const totals = mergePages(yearPeriod(YEAR), [page([1, 2, 3, 4, 5, 6]), page([7, 8, 9, 10, 11, 12])]);
    expect(totals.top_products.map((p) => p.product_id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(totals.other_products_revenue).toBe(300);
    expect(totals.revenue).toBe(7_800);
    expect(totals.months[0]).toEqual({ year: YEAR, month: 1, revenue: 7_800, orders: 12 });
    expect(totals.months[11]).toEqual({ year: YEAR, month: 12, revenue: 0, orders: 0 });
  });
});
