import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Db } from "./db";
import type { z } from "zod";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalPayload,
  askConfirmation,
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_EVENT,
  CONFIRM_WINDOW,
  CONFIRM_WINDOWS,
  ConfirmPayload,
  countOrders,
  endReport,
  MAX_PAGES,
  mergePages,
  periodOfParams,
  publishReport,
  readPage,
  ReportParams,
  resumeAfterConfirmation,
  saveTotals,
  setPagesDone,
  setSize,
  type PageKey,
  type PageTotals,
  type Period,
  type ReportSize,
  type ReportTotals,
} from "./sales-report";

/** The params after parsing (mode filled in). */
type Params = z.output<typeof ReportParams>;
import { resolveEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { createTenantRouter, type TenantRouter } from "./tenant-router";

/**
 * generate_sales_report: the year-end sales report as a Cloudflare Workflow
 * (step 13, REPORTS.md). Defined and bound in the same Worker that serves
 * /mcp; generate_sales_report creates an instance whose ID is the report ID.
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
/** What "count orders" saves. */
type CountResult = { refused: true } | { refused: false; size: ReportSize };
/** What "apply the answer" saves: go on, or the reason the task was cancelled. */
type Answer = { go: true } | { go: false; reason: string };

/** What the run returns, shown as the instance's output in the dashboard. */
export type ReportOutcome = { status: "published" | "refused" | "failed" | "expired" | "cancelled"; report_id: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Checked outside any step: the same params give the same answer on every replay.
    const params = ReportParams.parse(event.payload);
    const { reportId } = params;
    const ids = { org: params.tenant.orgId, user: params.tenant.userId, request: params.tenant.requestId, report: reportId };
    const outcome = (status: ReportOutcome["status"]): ReportOutcome => {
      log(`report_${status}`, ids);
      return { status, report_id: reportId };
    };

    const period = periodOfParams(params);

    // 1. Count the period's orders, so progress can say "page 2 of 3" and a
    // long report can state its size. Idempotent: a read, and the write sets the same numbers.
    let current = "count orders";
    let size: ReportSize;
    try {
      const counted: CountResult = await step.do(current, DATA_STEP, () => this.countAsStarter(params, period));
      if (counted.refused) return outcome("refused");
      size = counted.size;
    } catch (error) {
      return this.recordFailure(step, params, current, error, ids);
    }

    // 2. More than 12 months: ask the starter to confirm the size first (the task's input_required).
    if (size.months > CONFIRM_ABOVE_MONTHS) {
      const answer = await this.confirmSize(step, params, size);
      if (!answer.go) return outcome("cancelled");
    }

    // 3. Read the period in pages.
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
        // before. Its one write (the progress) only ever moves forward.
        const result: PageResult = await step.do(current, DATA_STEP, (): Promise<PageResult> => this.readAsStarter(params, period, from, n, size.pages));
        if (result.refused) return outcome("refused");
        pages.push(result.totals);
        after = result.totals.next;
        if (!after) break;
      }

      // 4. Add the pages up. Idempotent: a pure function of the saved pages.
      current = "compute totals";
      const truncated = after !== null;
      totals = await step.do(current, PURE_STEP, async (): Promise<ReportTotals> => mergePages(period, pages, truncated));

      // 5. Save the report (for an MCP task, this is where the task completes). Idempotent: an UPDATE of this report's one row with the same values.
      current = "save report";
      const finishedTotals = totals;
      const saved = await step.do(current, DATA_STEP, () =>
        this.asStarter(params, (db) => saveTotals(db, params.tenant.orgId, reportId, finishedTotals)),
      );
      if (!saved) return outcome("refused");
    } catch (error) {
      return this.recordFailure(step, params, current, error, ids);
    }

    // 6. Wait for an admin's approval. The instance sleeps here, using no CPU,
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

    // 7. Publish, after checking both people's rights again, now.
    // Idempotent: publishReport and endReport only change a report still awaiting approval.
    try {
      const payload = approval.payload;
      const published = await step.do("publish", DATA_STEP, () => this.publish(params, payload));
      return outcome(published ? "published" : "refused");
    } catch (error) {
      return this.recordFailure(step, params, "publish", error, ids);
    }
  }

  /**
   * The size confirmation (step 14, TASKS.md). The report row moves to
   * awaiting_confirmation, which tasks/get shows as input_required with a form
   * stating the size. The run waits for tasks/update's answer in windows of
   * CONFIRM_WINDOW; after each window without an answer it checks the starter
   * is still a member, so a user removed while the task waits has the task
   * cancelled within one window, with the reason. No answer in 24 hours cancels it too.
   */
  private async confirmSize(step: WorkflowStep, params: Params, size: ReportSize): Promise<Answer> {
    const { orgId } = params.tenant;
    const { reportId } = params;
    const cancel = async (reason: string): Promise<Answer> => {
      // Idempotent: ends the report only if it hasn't ended.
      await step.do("record cancellation", DATA_STEP, async () => {
        await this.asService(params, async (db) => {
          await endReport(db, orgId, reportId, "cancelled", reason);
        });
      });
      return { go: false, reason };
    };

    // Idempotent: moves the row from running to awaiting_confirmation, with the same size.
    await step.do("ask to confirm the size", DATA_STEP, () => this.asService(params, (db) => askConfirmation(db, orgId, reportId, size)));

    let payload: unknown = undefined;
    for (let window = 1; window <= CONFIRM_WINDOWS && payload === undefined; window++) {
      try {
        const event = await step.waitForEvent<ConfirmPayload>(`wait for confirmation ${window}`, { type: CONFIRM_EVENT, timeout: CONFIRM_WINDOW });
        payload = event.payload ?? null;
      } catch {
        // No answer in this window. Is the starter still allowed to run it? A read only.
        const stillMember = await step.do(`check the starter ${window}`, DATA_STEP, async () => (await this.who(this.router(), params.tenant)) !== null);
        if (!stillMember) return cancel(REMOVED_WHILE_WAITING);
      }
    }
    if (payload === undefined) return cancel("Nobody confirmed the report's size within 24 hours, so it was not built.");

    // The answer arrives later than the request that sent it: check again, now,
    // that it comes from the starter and that they are still a member.
    // Idempotent: the decision is a pure function of the saved answer and D1, and
    // resumeAfterConfirmation only moves a row that is still waiting.
    const answer: Answer = await step.do("apply the answer", DATA_STEP, async (): Promise<Answer> => {
      const parsed = ConfirmPayload.safeParse(payload);
      if (!parsed.success || parsed.data.userId !== params.tenant.userId) {
        return { go: false, reason: "The answer did not come from the person who started the report, so it was not built." };
      }
      const router = this.router();
      if (!(await this.who(router, params.tenant))) return { go: false, reason: REMOVED_WHILE_WAITING };
      if (!parsed.data.accept) return { go: false, reason: "The person who started the report declined to build a report this size." };
      await this.asService(params, (db) => resumeAfterConfirmation(db, orgId, reportId));
      return { go: true };
    });
    return answer.go ? answer : cancel(answer.reason);
  }

  private async countAsStarter(params: Params, period: Period): Promise<CountResult> {
    let size: ReportSize | null = null;
    const ok = await this.asStarter(params, async (db) => {
      size = await countOrders(db, params.tenant.orgId, period);
      await setSize(db, params.tenant.orgId, params.reportId, size);
    });
    return ok && size ? { refused: false, size } : { refused: true };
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
    // Step 16: its own service identity, never the starter's, so logs and the audit
    // log say a service wrote the status, and nothing can borrow the starter's rights.
    return { orgId: envelope.orgId, userId: REPORT_SERVICE_USER, role: "member", tier, requestId: envelope.requestId };
  }

  private async asService(params: Params, work: (db: Db) => Promise<unknown>): Promise<void> {
    const router = this.router();
    await router.forTenant(await this.serviceContext(router, params.tenant), work, { readOnly: false });
  }

  /**
   * Runs work as the starter, after checking they are still a member. If they
   * aren't, records the report as refused instead and returns false.
   */
  private async asStarter(params: Params, work: (db: Db) => Promise<unknown>): Promise<boolean> {
    const router = this.router();
    const ctx = await this.who(router, params.tenant);
    if (!ctx) {
      await router.forTenant(
        await this.serviceContext(router, params.tenant),
        async (db) => {
          await endReport(db, params.tenant.orgId, params.reportId, "refused", STARTER_GONE);
        },
        { readOnly: false },
      );
      return false;
    }
    await router.forTenant(ctx, work, { readOnly: false });
    return true;
  }

  private async readAsStarter(params: Params, period: Period, after: PageKey | null, page: number, pages: number): Promise<PageResult> {
    let totals: PageTotals | null = null;
    const ok = await this.asStarter(params, async (db) => {
      totals = await readPage(db, params.tenant.orgId, period, after);
      await setPagesDone(db, params.tenant.orgId, params.reportId, page, pages);
    });
    return ok && totals ? { refused: false, totals } : { refused: true };
  }

  /**
   * Authority at run time: the approval may have come days ago. Right before
   * publishing, the approver must still be an admin of this company and the
   * starter still a member. If either has lost the right, the report ends as
   * refused with the reason, and nothing is published.
   */
  private async publish(params: Params, payload: unknown): Promise<boolean> {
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
      async (db) => {
        if (refusal) await endReport(db, orgId, params.reportId, "refused", `Not published: ${refusal}`);
        else await publishReport(db, orgId, params.reportId, approver!.userId);
      },
      { readOnly: false },
    );
    return refusal === null;
  }

  /** A step that still failed after its retries: the report is marked failed, with where and a plain reason. */
  private async recordFailure(
    step: WorkflowStep,
    params: Params,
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
/** The report Workflow's own identity for status bookkeeping (no person behind it). */
export const REPORT_SERVICE_USER = "service-reports";

const REMOVED_WHILE_WAITING = "The person who started the report was removed from the company while it waited for their confirmation, so it was cancelled and nothing was built.";
