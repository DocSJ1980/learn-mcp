import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CONFIRM_EVENT,
  confirmationMessage,
  endReport,
  findReport,
  reportStatus,
  reportStatusAsText,
  type ConfirmPayload,
  type ReportParams,
  type ReportRow,
} from "./sales-report";
import { isAdmin, type TenantContext } from "./tenant";
import type { TenantRouter } from "./tenant-router";

/**
 * The year-end report as an MCP task (step 14, TASKS.md): the server side of
 * the Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28).
 *
 * The MCP SDK has no server helper for this version of the extension, so it is
 * built here on the SDK's extension points, the same way the SDK's own Skills
 * extension is: registerCapabilities() to advertise it in server/discover, and
 * setRequestHandler() for tasks/get, tasks/update and tasks/cancel.
 *
 * A task ID is a report ID, which is also the Workflow instance ID. Nothing
 * about a task lives in memory: every call reads the report row (under
 * row-level security, in the caller's company) and, for a run that may have
 * died, the Workflow instance. So any copy of the Worker answers for any task.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often the client should poll tasks/get. */
export const POLL_INTERVAL_MS = 3_000;
/** How long a task can be looked up: 3 days, how long the free plan keeps a Workflow run's record. */
export const TASK_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** The one input a report task can ask for. A key is never reused within a task (spec). */
export const CONFIRM_KEY = "confirm_report_size";

type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The task as tasks/get returns it (DetailedTask in the extension's schema). */
export type DetailedTask = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  result?: CallToolResult;
  error?: { code: number; message: string };
};

/**
 * Whether the client that sent this request declared the Tasks extension. In
 * the 2026-07-28 protocol every request carries the client's capabilities in
 * its _meta, and the SDK hands them to the handler as ctx.mcpReq.envelope.
 * A server must never answer with a task to a client that didn't declare it.
 */
export function clientSupportsTasks(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** The client's name and version (no user data), for the logs that show which clients use tasks. */
function clientName(ctx: unknown): string | null {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
  const info = envelope?.["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined;
  return info?.name?.slice(0, 60) ?? null;
}

/** What generate_sales_report returns to a client with Tasks, instead of a CallToolResult. */
export function createTaskResult(reportId: string, now = new Date()) {
  const at = now.toISOString();
  return {
    resultType: "task" as const,
    taskId: reportId,
    status: "working" as const,
    statusMessage: "Started: counting the orders in the period.",
    createdAt: at,
    lastUpdatedAt: at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

/** The Workflow run's own status, when the row alone can't tell (the run may have died or been stopped). */
export type RunStatus = { status: string; error?: { name: string } | null } | null;

/**
 * Maps a report row (and its run) to the task. The row is the source of truth;
 * the run is only checked while the row says the work is still going.
 */
export function taskFromReport(row: ReportRow, run: RunStatus = null): DetailedTask {
  const status = reportStatus(row);
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: row.updated_at.toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  const inProgress = row.status === "running" || row.status === "awaiting_confirmation";
  if (inProgress && run && (run.status === "errored" || run.status === "terminated")) {
    const message = `The background run ${run.status === "errored" ? "failed" : "was stopped"}. Nothing was published; start a new report with generate_sales_report.`;
    return { ...base, status: "failed", statusMessage: message, error: { code: -32603, message } };
  }
  switch (row.status) {
    case "running": {
      const p = status.progress;
      const message = p
        ? `Reading orders: page ${p.pages_done} of ${p.pages_total} (${p.percent}%), ${p.orders_total.toLocaleString("en-US")} orders in the period.`
        : `Started: ${row.current_step}.`;
      return { ...base, status: "working", statusMessage: message };
    }
    case "awaiting_confirmation": {
      const size = row.confirmation ?? { months: 0, orders: 0, pages: 0 };
      const message = confirmationMessage(status.period, size);
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm the report's size.",
        inputRequests: {
          [CONFIRM_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message,
              requestedSchema: {
                type: "object",
                properties: {
                  build: {
                    type: "boolean",
                    title: "Build this report",
                    description: `Yes builds the report over ${size.months} months; no cancels it.`,
                    default: true,
                  },
                },
                required: ["build"],
              },
            },
          },
        },
      };
    }
    case "awaiting_approval":
    case "published": {
      // Done: the report is built and saved. Publishing is a separate admin decision (approve_report).
      const result: CallToolResult = { content: [{ type: "text", text: reportStatusAsText(status) }], structuredContent: status, isError: false };
      return { ...base, status: "completed", statusMessage: "The report is ready.", result };
    }
    case "failed":
    case "expired": {
      const message = row.reason ?? `The report ${row.status}.`;
      return { ...base, status: "failed", statusMessage: message, error: { code: -32603, message } };
    }
    case "refused":
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.reason ?? "The report was cancelled." };
  }
}

const TaskIdParams = z.looseObject({ taskId: z.string().max(200) });
const UpdateParams = z.looseObject({ taskId: z.string().max(200), inputResponses: z.record(z.string(), z.unknown()).optional() });

/**
 * The answers of a tasks/update. The SDK lifts `inputResponses` out of the
 * params (the 2026-07-28 shape it shares with multi round-trip requests) and
 * hands it to the handler as ctx.mcpReq.inputResponses; read the params too, in case.
 */
function inputResponsesOf(params: { inputResponses?: Record<string, unknown> | undefined }, ctx: unknown): Record<string, unknown> {
  const lifted = (ctx as { mcpReq?: { inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq?.inputResponses;
  return { ...(params.inputResponses ?? {}), ...(lifted ?? {}) };
}
/** The client's answer to the form: an elicitation result. */
const ElicitAnswer = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.looseObject({ build: z.boolean().optional() }).optional(),
});

const needsTasks = () => new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
const REPORT_ID = /^rpt_[0-9a-f]{32}$/;

export type TaskDeps = {
  server: McpServer;
  tenant: TenantContext;
  router: TenantRouter;
  reports: Workflow<ReportParams>;
};

/**
 * Why a report action was refused. The task methods turn it into a JSON-RPC
 * error; the fallback tools (confirm_sales_report, cancel_sales_report) into a
 * tool error the model can read. Both say the same thing.
 */
export class ReportActionError extends Error {
  constructor(
    readonly kind: "not_found" | "forbidden" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "ReportActionError";
  }
}

/** The same message for another company's report and one that never existed, so a guessed ID reveals nothing. */
export const NOT_FOUND = "Failed to retrieve task: Task not found";

/**
 * What a caller can do to a report in progress, shared by the Tasks extension
 * (tasks/get, tasks/update, tasks/cancel) and the fallback tools for clients
 * without it. Every action starts with the same ownership check.
 */
export function reportActions({ tenant, router, reports }: Omit<TaskDeps, "server">) {
  const log = (event: string, taskId: string, fields: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event, org: tenant.orgId, user: tenant.userId, request: tenant.requestId, task: taskId, ...fields }));

  /**
   * The ownership check every action starts with: the row is read inside the
   * caller's company transaction, so row-level security hides another
   * company's report, and its run is never even looked up.
   */
  async function own(taskId: string): Promise<ReportRow> {
    if (!REPORT_ID.test(taskId)) throw new ReportActionError("not_found", NOT_FOUND);
    let row: ReportRow | null;
    try {
      row = await router.forTenant(tenant, (db) => findReport(db, tenant.orgId, taskId), { readOnly: true });
    } catch (error) {
      log("task_lookup_failed", taskId, { kind: error instanceof Error ? error.name : typeof error });
      throw new ReportActionError("unavailable", "The sales database did not respond (it may be waking up). Try again in a few seconds.");
    }
    if (!row) throw new ReportActionError("not_found", NOT_FOUND);
    return row;
  }

  async function runStatus(row: ReportRow): Promise<RunStatus> {
    if (row.status !== "running" && row.status !== "awaiting_confirmation") return null;
    try {
      const run = await (await reports.get(row.report_id)).status();
      return { status: run.status, error: run.error ?? null };
    } catch {
      // The run's record may be gone (kept 3 days on the free plan); the row stays the source of truth.
      return null;
    }
  }

  /**
   * The starter's answer to the size confirmation. Returns false when there was
   * nothing to answer (the report no longer waits), which the spec says to ignore.
   */
  async function confirm(row: ReportRow, accept: boolean): Promise<boolean> {
    // Only the person who started the report may answer its confirmation.
    if (row.started_by !== tenant.userId) {
      log("task_update_refused", row.report_id, { reason: "not_starter" });
      throw new ReportActionError("forbidden", "Only the person who started this report can answer its confirmation.");
    }
    if (row.status !== "awaiting_confirmation") return false;
    // The user comes from the verified token. The run checks again that it is the
    // starter and that they are still a member before it acts on the answer.
    const payload: ConfirmPayload = { userId: tenant.userId, requestId: tenant.requestId, accept };
    try {
      await (await reports.get(row.report_id)).sendEvent({ type: CONFIRM_EVENT, payload });
    } catch (error) {
      log("task_update_send_failed", row.report_id, { kind: error instanceof Error ? error.name : typeof error });
      throw new ReportActionError("unavailable", "The answer could not be delivered to the report's run. Send it again in a few seconds.");
    }
    log("task_update", row.report_id, { accept });
    return true;
  }

  /** Cancels a report still in progress and terminates its run. Returns false when it had already finished. */
  async function cancel(row: ReportRow): Promise<boolean> {
    // A finished report stays as it is: cancelling it changes nothing (cancellation is cooperative).
    if (row.status !== "running" && row.status !== "awaiting_confirmation") return false;
    const starter = row.started_by === tenant.userId;
    if (!starter && !isAdmin(tenant)) {
      throw new ReportActionError("forbidden", "Only the person who started this report or a company admin can cancel it.");
    }
    // Record the cancellation first, then stop the run. Even if stopping the run
    // failed, it could publish nothing: every later write of the run needs the
    // row to still be running, and approve_report needs it awaiting approval.
    const reason = `Cancelled by ${starter ? "the person who started it" : "a company admin"}. Nothing was built or published.`;
    try {
      await router.forTenant(tenant, (db) => endReport(db, tenant.orgId, row.report_id, "cancelled", reason, ["running", "awaiting_confirmation"]), {
        readOnly: false,
      });
    } catch (error) {
      log("task_cancel_failed", row.report_id, { kind: error instanceof Error ? error.name : typeof error });
      throw new ReportActionError("unavailable", "The report could not be cancelled. Try again in a few seconds.");
    }
    try {
      await (await reports.get(row.report_id)).terminate();
    } catch (error) {
      // Already finished or gone: the row already says cancelled.
      log("task_terminate_failed", row.report_id, { kind: error instanceof Error ? error.name : typeof error });
    }
    log("task_cancelled", row.report_id, { by: starter ? "starter" : "admin" });
    return true;
  }

  return { own, runStatus, confirm, cancel };
}

/** A refused action as the JSON-RPC error the Tasks extension expects. */
function asProtocolError(error: unknown): unknown {
  if (!(error instanceof ReportActionError)) return error;
  return new ProtocolError(error.kind === "unavailable" ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams, error.message);
}

/** Advertises the Tasks extension and answers tasks/get, tasks/update and tasks/cancel for the caller's company. */
export function registerReportTasks({ server, tenant, router, reports }: TaskDeps): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
  const actions = reportActions({ tenant, router, reports });
  const guarded = async <T,>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw asProtocolError(error);
    }
  };

  server.server.setRequestHandler("tasks/get", { params: TaskIdParams }, async (params, ctx) => {
    if (!clientSupportsTasks(ctx)) throw needsTasks();
    return guarded(async () => {
      const row = await actions.own(params.taskId);
      return { ...taskFromReport(row, await actions.runStatus(row)) };
    });
  });

  server.server.setRequestHandler("tasks/update", { params: UpdateParams }, async (params, ctx) => {
    if (!clientSupportsTasks(ctx)) throw needsTasks();
    return guarded(async () => {
      const row = await actions.own(params.taskId);
      const raw = inputResponsesOf(params, ctx)[CONFIRM_KEY];
      if (row.started_by !== tenant.userId || raw !== undefined) {
        const answer = ElicitAnswer.safeParse(raw);
        const accept = answer.success && answer.data.action === "accept" && answer.data.content?.build !== false;
        // The spec: an answer for a request no longer pending is ignored, not refused.
        await actions.confirm(row, accept);
      }
      return {};
    });
  });

  server.server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async (params, ctx) => {
    if (!clientSupportsTasks(ctx)) throw needsTasks();
    return guarded(async () => {
      await actions.cancel(await actions.own(params.taskId));
      return {};
    });
  });
}

/** Logged when generate_sales_report answers with a task or with the fallback, so the live test shows which clients use tasks. */
export function logTaskChoice(tenant: TenantContext, taskId: string, asTask: boolean, ctx: unknown) {
  console.log(JSON.stringify({ event: "report_task_started", as_task: asTask, client: clientName(ctx), org: tenant.orgId, request: tenant.requestId, task: taskId }));
}
