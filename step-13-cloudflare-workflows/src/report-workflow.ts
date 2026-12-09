import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Db } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalPayload,
  endReport,
  MAX_PAGES,
  mergePages,
  publishReport,
  readPage,
  ReportParams,
  saveTotals,
  setStep,
  type PageKey,
  type PageTotals,
  type ReportTotals,
} from "./sales-report";
import { resolveEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { createTenantRouter, type TenantRouter } from "./tenant-router";

/**
 * generate_sales_report: the year-end sales report as a Cloudflare Workflow
 * (step 13, REPORTS.md). Defined and bound in the same Worker that serves
 * /mcp; start_sales_report creates an instance whose ID is the report ID.
 *
 * Each step.do below is saved when it finishes. If the Worker crashes, is
 * redeployed or a step throws, the run resumes from the last saved step: a
 * finished step is not run again, its saved result is handed back. So:
 * - every side effect is inside a step, and every step is safe to run twice
 *   (each one's comment says why);
 * - code outside steps only decides what to run next, from saved results, so
 *   it takes the same path every time it is replayed;
 * - nothing about the run lives in this object's fields.
 *
 * The params carry the step 7 tenant envelope (company, user, request), never
 * a role. Before every step that touches data, the envelope is resolved again
 * from D1: the starter must still be a member, right now. The publish step
 * checks the approver the same way, right before publishing.
 */

/**
 * Every data step: up to 4 retries 10, 20, 40, 80 seconds apart (a sleeping
 * Neon compute is awake long before the last), and a minute per try.
 */
const DATA_STEP: WorkflowStepConfig = {
  retries: { limit: 4, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

/** Adding up saved results needs no database, so a failure there is a bug: retry once, then fail. */
const PURE_STEP: WorkflowStepConfig = { retries: { limit: 1, delay: "1 second" }, timeout: "30 seconds" };

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));

/** What a "read orders page N" step saves: the page's totals, or that the starter lost the right to run it. */
type PageResult = { refused: true } | { refused: false; totals: PageTotals };

/** What the run returns, shown as the instance's output in the dashboard. */
export type ReportOutcome = { status: "published" | "refused" | "failed" | "expired"; report_id: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Checked outside any step: the same params give the same answer on every replay.
    const params = ReportParams.parse(event.payload);
    const { reportId, year } = params;
    const ids = { org: params.tenant.orgId, user: params.tenant.userId, request: params.tenant.requestId, report: reportId };
    const outcome = (status: ReportOutcome["status"]): ReportOutcome => {
      log(`report_${status}`, ids);
      return { status, report_id: reportId };
    };

    // 1. Read the year in pages. `current` names the step being run, for the failure record.
    let current = "read orders page 1";
    let totals: ReportTotals;
    try {
      const pages: PageTotals[] = [];
      let after: PageKey | null = null;
      let page = 0;
      while (page < MAX_PAGES) {
        page += 1;
        current = `read orders page ${page}`;
        const from: PageKey | null = after;
        const n = page;
        // Idempotent: a read, and the page is fixed by the saved key of the page
        // before. Its one write (current_step) sets the same text again.
        const result: PageResult = await step.do(current, DATA_STEP, (): Promise<PageResult> => this.readAsStarter(params, from, n));
        if (result.refused) return outcome("refused");
        pages.push(result.totals);
        after = result.totals.next;
        if (!after) break;
      }

      // 2. Add the pages up. Idempotent: a pure function of the saved pages.
      current = "compute totals";
      const truncated = after !== null;
      totals = await step.do(current, PURE_STEP, async (): Promise<ReportTotals> => mergePages(year, pages, truncated));

      // 3. Save the report. Idempotent: an UPDATE of this report's one row with the same values.
      current = "save report";
      const finishedTotals = totals;
      const saved = await step.do(current, DATA_STEP, () =>
        this.asStarter(params, (db) => saveTotals(db, params.tenant.orgId, reportId, finishedTotals)),
      );
      if (!saved) return outcome("refused");
    } catch (error) {
      return this.recordFailure(step, params, current, error, ids);
    }

    // 4. Wait for an admin's approval. The instance sleeps here, using no CPU,
    // until approve_report sends the event or the timeout passes (then it throws).
    let approval;
    try {
      approval = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      // Idempotent: ends the report only if it is still waiting.
      await step.do("record expiry", DATA_STEP, () =>
        this.asService(params, (db) => endReport(db, params.tenant.orgId, reportId, "expired", `Nobody approved the report within ${APPROVAL_TIMEOUT}.`)),
      );
      return outcome("expired");
    }

    // 5. Publish, after checking both people's rights again, now.
    // Idempotent: publishReport and endReport only change a report still awaiting approval.
    try {
      const payload = approval.payload;
      const published = await step.do("publish", DATA_STEP, () => this.publish(params, payload));
      return outcome(published ? "published" : "refused");
    } catch (error) {
      return this.recordFailure(step, params, "publish", error, ids);
    }
  }

  /** A fresh router for one step: its placement memo lives only as long as the step. */
  private router(): TenantRouter {
    return createTenantRouter(this.env);
  }

  /** Who this user is in the run's company now, from D1: membership and current role. */
  private async who(router: TenantRouter, envelope: TenantEnvelope): Promise<TenantContext | null> {
    const result = await resolveEnvelope(this.env.DB, envelope, async (orgId) => (await router.placement(orgId)).tier);
    return result.ok ? result.tenant : null;
  }

  /**
   * A context for recording an ending when the person can't be used (they were
   * removed): only to write this report's status, never to read sales data.
   * The tier comes from the catalog, so the write goes to the right database.
   */
  private async serviceContext(router: TenantRouter, envelope: TenantEnvelope): Promise<TenantContext> {
    const { tier } = await router.placement(envelope.orgId);
    return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier, requestId: envelope.requestId };
  }

  private async asService(params: ReportParams, work: (db: Db) => Promise<void>): Promise<void> {
    const router = this.router();
    await router.forTenant(await this.serviceContext(router, params.tenant), work, { readOnly: false });
  }

  /**
   * Runs work as the starter, after checking they are still a member. If they
   * aren't, records the report as refused instead and returns false.
   */
  private async asStarter(params: ReportParams, work: (db: Db) => Promise<void>): Promise<boolean> {
    const router = this.router();
    const ctx = await this.who(router, params.tenant);
    if (!ctx) {
      await router.forTenant(
        await this.serviceContext(router, params.tenant),
        (db) => endReport(db, params.tenant.orgId, params.reportId, "refused", STARTER_GONE),
        { readOnly: false },
      );
      return false;
    }
    await router.forTenant(ctx, work, { readOnly: false });
    return true;
  }

  private async readAsStarter(params: ReportParams, after: PageKey | null, page: number): Promise<PageResult> {
    let totals: PageTotals | null = null;
    const ok = await this.asStarter(params, async (db) => {
      await setStep(db, params.tenant.orgId, params.reportId, `reading orders, page ${page}`);
      totals = await readPage(db, params.tenant.orgId, params.year, after);
    });
    return ok && totals ? { refused: false, totals } : { refused: true };
  }

  /**
   * Authority at run time: the approval may have come days ago. Right before
   * publishing, the approver must still be an admin of this company and the
   * starter still a member. If either has lost the right, the report ends as
   * refused with the reason, and nothing is published.
   */
  private async publish(params: ReportParams, payload: unknown): Promise<boolean> {
    const router = this.router();
    const { orgId } = params.tenant;
    const approval = ApprovalPayload.safeParse(payload);
    const approver = approval.success
      ? await this.who(router, { orgId, userId: approval.data.approverId, requestId: approval.data.requestId })
      : null;
    const starter = await this.who(router, params.tenant);
    let refusal: string | null = null;
    if (!approval.success) refusal = "the approval could not be read.";
    else if (!approver) refusal = "the admin who approved it is no longer a member of the company.";
    else if (approver.role !== "admin") refusal = "the person who approved it is no longer an admin of the company.";
    else if (!starter) refusal = STARTER_GONE;

    const ctx = approver ?? (await this.serviceContext(router, params.tenant));
    await router.forTenant(
      ctx,
      (db) => (refusal ? endReport(db, orgId, params.reportId, "refused", `Not published: ${refusal}`) : publishReport(db, orgId, params.reportId, approver!.userId)),
      { readOnly: false },
    );
    return refusal === null;
  }

  /** A step that still failed after its retries: the report is marked failed, with where and a plain reason. */
  private async recordFailure(
    step: WorkflowStep,
    params: ReportParams,
    where: string,
    error: unknown,
    ids: Record<string, unknown>,
  ): Promise<ReportOutcome> {
    const kind = error instanceof Error ? error.name : typeof error;
    log("report_step_failed", { ...ids, step: where, kind });
    // The message can quote data, so only the step and the kind of error are recorded.
    const reason = `The step "${where}" kept failing after 5 tries (${kind}; the database may have been unavailable). Nothing was published.`;
    await step.do("record failure", DATA_STEP, () => this.asService(params, (db) => endReport(db, params.tenant.orgId, params.reportId, "failed", reason)));
    return { status: "failed", report_id: params.reportId };
  }
}

const STARTER_GONE = "the person who started it is no longer a member of the company.";
