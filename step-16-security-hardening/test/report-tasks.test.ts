import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { CONFIRM_KEY, POLL_INTERVAL_MS, TASKS_EXTENSION } from "../src/report-tasks";
import { CONFIRM_EVENT, newReportId } from "../src/sales-report";
import { addMember, callToolAs, removeMember, sendAs, signUp, text } from "./helpers";
import { makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 14: the year-end report as an MCP task (TASKS.md).
 *
 * The client side is played by plain JSON-RPC calls with the Tasks extension
 * declared in each request's _meta, the way a 2026-07-28 client sends them.
 * The Workflow runs are real (local Workers runtime and Postgres), watched and,
 * where a test needs it, steered with the introspector.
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

/** A client that declares the Tasks extension, as Claude does. */
const WITH_TASKS = {
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } },
};

/** Starts generate_sales_report as a client with Tasks. */
async function startTask(as: Ctx, args: Record<string, unknown> = { year: 2025 }) {
  const body = await sendAs(as, "tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report", WITH_TASKS);
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result!;
}
const task = (as: Ctx, method: "tasks/get" | "tasks/cancel" | "tasks/update", params: Record<string, unknown>, meta: Record<string, unknown> = WITH_TASKS) =>
  sendAs(as, method, params, params.taskId as string, meta);
const getTask = async (as: Ctx, taskId: string) => {
  const body = await task(as, "tasks/get", { taskId });
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result!;
};
const answer = (as: Ctx, taskId: string, build: boolean) =>
  task(as, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { build } } } });
const row = async (orgId: string, reportId: string) =>
  (await sharedOwner.query("SELECT * FROM reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0];

/** 18 months: more than a year, so the task asks to confirm the size first. */
const LONG = { from_month: "2024-07", to_month: "2025-12" };

describe("the Tasks extension", () => {
  it("is advertised in server/discover", async () => {
    const discover = (await sendAs(t.a.asMember, "server/discover", {})).result!;
    expect(discover.capabilities.extensions[TASKS_EXTENSION]).toEqual({});
  });

  it("runs a report as a task: a handle at once, progress while working, then the report as the result", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const created = await startTask(t.a.asMember);
    // A CreateTaskResult, not a CallToolResult: the task ID is the report (and Workflow instance) ID.
    expect(created).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: POLL_INTERVAL_MS });
    expect(created.taskId).toMatch(/^rpt_[0-9a-f]{32}$/);
    // The SDK adds an empty content list to every tools/call result; clients go by resultType.
    const taskId = created.taskId as string;

    // Findable at once, as the spec requires.
    expect(await getTask(t.a.asMember, taskId)).toMatchObject({ taskId, status: "working", resultType: "complete" });

    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "read orders page 1" });
    const working = await getTask(t.a.asMember, taskId);
    if (working.status === "working") expect(working.statusMessage).toMatch(/Reading orders: page \d of \d \(\d+%\)/);

    await run!.waitForStepResult({ name: "save report" });
    const done = await getTask(t.a.asMember, taskId);
    expect(done).toMatchObject({ taskId, status: "completed", result: { isError: false } });
    expect(done.result.structuredContent).toMatchObject({ report_id: taskId, status: "awaiting_approval", progress: { percent: 100 } });
    expect(done.result.structuredContent.summary.orders).toBeGreaterThan(0);
    expect(done.result.content[0].text).toMatch(/Revenue PKR/);
    // The fallback tool reads the same report.
    expect((await callToolAs(t.a.asMember, "get_report_status", { report_id: taskId })).structuredContent.status).toBe("awaiting_approval");
  });

  it("answers a client without Tasks with a normal result, and refuses its tasks/get", async () => {
    const result = await callToolAs(t.a.asMember, "generate_sales_report", { year: 2025 });
    expect(result.resultType).toBe("complete");
    expect(result.structuredContent).toMatchObject({ status: "running", period: { from: "2025-01", to: "2025-12" } });
    expect(text(result)).toMatch(/get_report_status/);
    const body = await task(t.a.asMember, "tasks/get", { taskId: result.structuredContent.report_id }, {});
    expect(body.error?.code).toBe(-32021);
  });

  it("refuses a bad period at the schema", async () => {
    for (const args of [{ from_month: "2025-06" }, { from_month: "2025-06", to_month: "2025-01" }, { from_month: "2022-01", to_month: "2025-12" }, { year: 2025, ...LONG }]) {
      expect((await callToolAs(t.a.asMember, "generate_sales_report", args)).isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("tenant isolation", () => {
  it("refuses another company's task ID in tasks/get, tasks/update and tasks/cancel exactly like an unknown one", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(t.a.asAdmin, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });

    const unknown = await task(t.b.asAdmin, "tasks/get", { taskId: newReportId() });
    expect(unknown.error).toEqual({ code: -32602, message: "Failed to retrieve task: Task not found" });
    for (const method of ["tasks/get", "tasks/cancel"] as const) {
      expect((await task(t.b.asAdmin, method, { taskId })).error, method).toEqual(unknown.error);
    }
    expect((await answer(t.b.asAdmin, taskId, true)).error).toEqual(unknown.error);
    expect((await task(t.b.asAdmin, "tasks/get", { taskId: "../org_a" })).error).toEqual(unknown.error);

    // A's task is untouched: still waiting for A's answer, and its run still going.
    expect(await row(t.a.orgId, taskId)).toMatchObject({ status: "awaiting_confirmation" });
    expect((await getTask(t.a.asAdmin, taskId)).status).toBe("input_required");
    await task(t.a.asAdmin, "tasks/cancel", { taskId });
  });
});

describe("cancellation", () => {
  it("cancelling a task terminates its Workflow run, and nothing is built", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(t.a.asMember, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });

    expect((await task(t.a.asMember, "tasks/cancel", { taskId })).result).toMatchObject({ resultType: "complete" });
    await run!.waitForStatus("terminated");
    const instance = await env.SALES_REPORTS.get(taskId);
    expect((await instance.status()).status).toBe("terminated");

    expect(await getTask(t.a.asMember, taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/Cancelled by the person who started it/) });
    expect(await row(t.a.orgId, taskId)).toMatchObject({ status: "cancelled", totals: null, published_at: null });
    // A finished task stays as it is.
    expect((await task(t.a.asMember, "tasks/cancel", { taskId })).result).toMatchObject({ resultType: "complete" });
  });

  it("only the starter or an admin may cancel", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const other = await signUp("OtherMember");
    await addMember(t.a.orgId, other.userId, "member");
    const otherCtx = { ...t.a.asMember, userId: other.userId };
    const { taskId } = await startTask(t.a.asMember, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    expect((await task(otherCtx, "tasks/cancel", { taskId })).error?.message).toMatch(/Only the person who started this report or a company admin/);
    expect((await task(t.a.asAdmin, "tasks/cancel", { taskId })).result).toMatchObject({ resultType: "complete" });
    await run!.waitForStatus("terminated");
    expect((await getTask(t.a.asAdmin, taskId)).statusMessage).toMatch(/Cancelled by a company admin/);
  });
});

describe("input_required: confirming a report of more than a year", () => {
  it("asks with a form that states the size, and continues when the starter confirms", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(t.a.asMember, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });

    const waiting = await getTask(t.a.asMember, taskId);
    expect(waiting.status).toBe("input_required");
    const request = waiting.inputRequests[CONFIRM_KEY];
    expect(request.method).toBe("elicitation/create");
    expect(request.params).toMatchObject({ mode: "form", requestedSchema: { properties: { build: { type: "boolean" } }, required: ["build"] } });
    expect(request.params.message).toMatch(/covers 18 months \(Jul 2024 to Dec 2025\): [\d,]+ orders/);

    // Another member of the same company can't answer it.
    const other = await signUp("Bystander");
    await addMember(t.a.orgId, other.userId, "member");
    expect((await answer({ ...t.a.asMember, userId: other.userId }, taskId, true)).error?.message).toMatch(/Only the person who started this report/);
    expect((await getTask(t.a.asMember, taskId)).status).toBe("input_required");

    expect((await answer(t.a.asMember, taskId, true)).result).toMatchObject({ resultType: "complete" });
    await run!.waitForStepResult({ name: "save report" });
    const done = await getTask(t.a.asMember, taskId);
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent).toMatchObject({ period: { from: "2024-07", to: "2025-12" } });
    expect(done.result.structuredContent.summary.months).toHaveLength(18);
  });

  it("cancels when the starter declines", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(t.a.asMember, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    await answer(t.a.asMember, taskId, false);
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", report_id: taskId });
    expect(await getTask(t.a.asMember, taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/declined/) });
  });

  it("doesn't ask for a report of 12 months or less", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(t.a.asMember, { from_month: "2025-01", to_month: "2025-12" });
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });
    expect((await getTask(t.a.asMember, taskId)).status).toBe("completed");
  });
});

describe("clients without Tasks: the same confirmation and cancel as tools", () => {
  /** Starts the 18-month report as a client that didn't declare Tasks (ChatGPT, or Claude without it). */
  async function startPlain(as: Ctx) {
    const result = await callToolAs(as, "generate_sales_report", LONG);
    expect(result.resultType).toBe("complete");
    return result.structuredContent.report_id as string;
  }

  it("get_report_status tells the model to ask the user, and confirm_sales_report builds it", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const reportId = await startPlain(t.a.asMember);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });

    const status = await callToolAs(t.a.asMember, "get_report_status", { report_id: reportId });
    expect(status.structuredContent).toMatchObject({ status: "awaiting_confirmation", confirmation: { months: 18 } });
    expect(text(status)).toMatch(/confirm_sales_report/);

    // Only the starter answers, through the same check as tasks/update.
    const other = await signUp("ToolBystander");
    await addMember(t.a.orgId, other.userId, "member");
    const refused = await callToolAs({ ...t.a.asMember, userId: other.userId }, "confirm_sales_report", { report_id: reportId, build: true });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/Only the person who started this report/);

    const confirmed = await callToolAs(t.a.asMember, "confirm_sales_report", { report_id: reportId, build: true });
    expect(confirmed.isError).toBeFalsy();
    expect(text(confirmed)).toMatch(/Confirmed/);
    await run!.waitForStepResult({ name: "save report" });
    expect(await row(t.a.orgId, reportId)).toMatchObject({ status: "awaiting_approval" });
    // A second answer changes nothing.
    expect(text(await callToolAs(t.a.asMember, "confirm_sales_report", { report_id: reportId, build: false }))).toMatch(/not waiting for a confirmation/);
  });

  it("confirm_sales_report with build false cancels it", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const reportId = await startPlain(t.a.asMember);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    expect(text(await callToolAs(t.a.asMember, "confirm_sales_report", { report_id: reportId, build: false }))).toMatch(/Declined/);
    await run!.waitForStatus("complete");
    expect(await row(t.a.orgId, reportId)).toMatchObject({ status: "cancelled", totals: null });
  });

  it("cancel_sales_report terminates the run; another company's report looks like an unknown one", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const reportId = await startPlain(t.a.asMember);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });

    const unknown = await callToolAs(t.b.asAdmin, "cancel_sales_report", { report_id: newReportId() });
    const foreign = await callToolAs(t.b.asAdmin, "cancel_sales_report", { report_id: reportId });
    expect(foreign.isError).toBe(true);
    expect(text(foreign).replace(reportId, "ID")).toBe(text(unknown).replace(/rpt_[0-9a-f]+/, "ID"));
    expect((await row(t.a.orgId, reportId)).status).toBe("awaiting_confirmation");

    expect(text(await callToolAs(t.a.asMember, "cancel_sales_report", { report_id: reportId }))).toMatch(/cancelled and its background run stopped/);
    await run!.waitForStatus("terminated");
    expect(await row(t.a.orgId, reportId)).toMatchObject({ status: "cancelled", published_at: null });
    expect(text(await callToolAs(t.a.asMember, "cancel_sales_report", { report_id: reportId }))).toMatch(/already finished/);
  });
});

describe("authority at run time", () => {
  /** A member of company A who can be removed without touching the fixture. */
  async function removableMember(label: string) {
    const person = await signUp(label);
    await addMember(t.a.orgId, person.userId, "member");
    return { person, ctx: { ...t.a.asMember, userId: person.userId } };
  }

  it("cancels a task whose starter is removed while it waits in input_required (found when the wait window ends)", async () => {
    const { person, ctx } = await removableMember("WaitingStarter");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    // The first 10-minute window ends at once, after the removal.
    await runs.modifyAll((m) => m.forceEventTimeout({ name: "wait for confirmation 1" }));
    const { taskId } = await startTask(ctx, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    await removeMember(t.a.orgId, person.userId);

    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", report_id: taskId });
    // An admin sees why; nothing was read or built.
    const seen = await getTask(t.a.asAdmin, taskId);
    expect(seen).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/removed from the company while it waited/) });
    expect(await row(t.a.orgId, taskId)).toMatchObject({ status: "cancelled", totals: null, pages_done: 0 });
  });

  it("cancels instead of continuing when the answer arrives after the starter was removed", async () => {
    const { person, ctx } = await removableMember("LateAnswer");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(ctx, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    // The answer was sent (tasks/update checked them then), and the removal lands before the run acts on it.
    await removeMember(t.a.orgId, person.userId);
    await (await env.SALES_REPORTS.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: person.userId, requestId: "req_late", accept: true } });

    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", report_id: taskId });
    expect(await row(t.a.orgId, taskId)).toMatchObject({ status: "cancelled", totals: null, reason: expect.stringMatching(/removed from the company/) });
  });

  it("a removed starter can no longer reach their task at all", async () => {
    // index.ts re-checks membership on every request, so a removed user's
    // tasks/get never reaches this server. Here: their company changed, so the task is another company's.
    const { person, ctx } = await removableMember("GoneStarter");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const { taskId } = await startTask(ctx, LONG);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "ask to confirm the size" });
    expect((await task({ ...ctx, orgId: person.personalOrgId }, "tasks/get", { taskId })).error?.code).toBe(-32602);
    await task(t.a.asAdmin, "tasks/cancel", { taskId });
  });
});
