# Step 14: the year-end report as an MCP task (plan)

Prompt 2 of step 14. Step 13 built the year-end sales report as a Cloudflare
Workflow with our own start and status tools (REPORTS.md). This step puts the
standard MCP Tasks extension in front of the same Workflow, so a client that
supports Tasks can start, follow, answer, cancel and collect it without our
custom tools.

## 1. What the Tasks extension says (2026-07-28)

Sources: [Tasks overview](https://modelcontextprotocol.io/extensions/tasks/overview),
the extension's specification (`tasks.md`, 2026-07-28) and its schema
(`schema/2026-07-28/schema.ts` in `modelcontextprotocol/ext-tasks`).

- **Opt-in on both sides.** The server lists `"io.modelcontextprotocol/tasks": {}`
  under `capabilities.extensions` in `server/discover`. A client that wants tasks
  declares the same key in each request's
  `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`. There is no
  per-call "make this a task" flag: **the server decides**. A server must never
  return a task to a client that didn't declare the extension.
- **Starting.** Instead of a `CallToolResult`, `tools/call` returns a
  `CreateTaskResult`: `{ resultType: "task", taskId, status, statusMessage?,
  createdAt, lastUpdatedAt, ttlMs, pollIntervalMs? }`. The task must already be
  findable by `tasks/get` when this answer is sent.
- **Lifecycle.** `working` ⇄ `input_required`, then one of the terminal
  statuses `completed`, `failed` or `cancelled`.
- **`tasks/get {taskId}`** returns the task. While `working`, `statusMessage`
  carries progress (the extension has no progress number or progress
  notifications). In `input_required` it carries `inputRequests`, a map of
  standalone requests such as `elicitation/create` (form mode), each under a key
  that is never reused. In `completed` it carries `result`: the same
  `CallToolResult` the tool would have returned. In `failed` it carries a
  JSON-RPC `error`. A `cancelled` task has no payload.
- **`tasks/update {taskId, inputResponses}`** answers the outstanding requests
  by key (for example `{ "confirm-size": { action: "accept", content: {...} } }`)
  and returns an empty ack. The task then goes back to `working`.
- **`tasks/cancel {taskId}`** asks for cancellation and returns an empty ack.
  Cancellation is cooperative: the server stops the work.
- **No `tasks/list`** (so one caller can't see another's task IDs) and no
  separate result method: the result rides on `tasks/get`.
- **Errors.** An unknown or expired task ID is JSON-RPC `-32602` ("Task not
  found"). A client that didn't declare the extension gets `-32021`.
- **Security.** Task IDs must be unguessable, and every task request must be
  authorised for that caller.
- **Optional.** `notifications/tasks` pushed over `subscriptions/listen`. Not
  needed: clients poll `tasks/get` at `pollIntervalMs`.

**Client support (2026-12-09).** Anthropic announced Tasks as generally available
in Claude and Claude Code on 2026-11-24 (Pro, Max and Ultra; rolling out to Team
and Enterprise). The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix)
shows no Tasks entry for ChatGPT. So Claude is expected to use tasks, and ChatGPT
the fallback. The live test records what each client actually declared: the
server logs every `tools/call` that declares the extension.

**SDK.** `@modelcontextprotocol/server` 2.4.0 has no server-side helper for the
2026-07-28 Tasks extension. It ships only the older 2025-11-25 experimental task
types. Its `@modelcontextprotocol/ext-tasks` package is client-side. So the
server side is ours, written on the SDK's public extension points, the same way
the SDK's own Skills extension is built:
`server.server.registerCapabilities({ extensions: {...} })` and
`server.server.setRequestHandler("tasks/get", { params }, handler)`. The SDK
already lets a `tools/call` result carry a non-`complete` `resultType`, so a
`CreateTaskResult` passes through.

## 2. How a task maps to the Workflow

| Task | Workflow and `reports` row (Neon) |
| --- | --- |
| `taskId` | the report ID = the Workflow instance ID (`rpt_` + 32 random hex digits, 128 bits, unguessable) |
| created | `reports` row inserted (under row-level security), then `SALES_REPORTS.create({ id })`, then the `CreateTaskResult` is returned |
| `working` + `statusMessage` | row `running`; `current_step` names the step, e.g. "Reading orders: page 2 of 3 (67%)" |
| `input_required` | row `awaiting_confirmation`; the run waits in `step.waitForEvent("confirmation")` |
| `completed` + `result` | row `awaiting_approval` or `published`: the totals are saved; `result` is the same summary `get_report_status` gives (text + `structuredContent`) |
| `failed` + `error` | row `failed` (a step kept failing), `expired`, or the run itself `errored`/`terminated` outside our control |
| `cancelled` + `statusMessage` | row `cancelled`: by `tasks/cancel`, by declining the confirmation, or because the starter lost the right (`refused`) |

**When is the task done?** When the report is built and saved. Approving and
publishing stays a separate admin decision (`approve_report`), exactly as in
step 13. A finished task never publishes anything by itself.

**State lives only in Neon and the Workflow.** No task store in memory or in a
Durable Object. Any copy of the stateless Worker answers `tasks/get` by reading
the row under row-level security and, for a run that may have died, the
instance's status (lesson 17.4).

**Ownership.** Every `tasks/get`, `tasks/update` and `tasks/cancel` reads the
row first, inside the caller's company transaction. Another company's ID finds
no row and gets the same `-32602 Task not found` as an ID that never existed,
so a guessed ID reveals nothing. `tasks/update` (the confirmation) also must
come from the **same user** who started the task.

## 3. The new pieces

- **`generate_sales_report`**: a new tool, the task-based face of the report.
  Input: either `year`, or `from_month` and `to_month` (`YYYY-MM`, at most 36
  months).
  - Client declared Tasks: it returns a `CreateTaskResult` (`working`,
    `pollIntervalMs` 3000, `ttlMs` 3 days, which is how long the free plan keeps a
    Workflow's record).
  - Client didn't: it returns a normal result with the report ID and a pointer
    to `get_report_status`, and opens the TaskStatus widget.
  - It uses the same Workflow class as step 13's report, with one extra
    param, `mode: "task"`.
- **Workflow changes** (`mode: "task"` only; step 13's runs keep their path):
  1. A new first step, `count orders`, saves the number of orders and pages in
     the period, so progress can say "page 2 of 3".
  2. If the period covers more than 12 months, the run sets the row to
     `awaiting_confirmation` with the size ("18 months, 456 orders in 3 pages")
     and waits for the confirmation event. It waits in windows of 10 minutes, and
     after each window it checks that the starter is still a member. A starter
     removed while it waits ends the task as **cancelled**, with the reason. No
     answer within 24 hours also cancels it.
  3. When the answer arrives, the run checks the starter's membership again.
     Accept continues; decline cancels.
- **`tasks/update`**: checks the answer comes from the starter, in the same
  company, while the row still waits, then sends the confirmation event with the
  user ID and request ID. The run checks them again.
- **`tasks/cancel`**: ownership check, then the row is set to `cancelled` (only
  if not already ended) and the instance is terminated. A terminated run can't
  publish. A task that already finished is left as it is (ack, no change).
- **Migration `0019_report_tasks.sql`**:
  - `reports` gets `period_start`/`period_end` (back-filled from `year`), `mode`,
    `pages_total` and `confirmation` (the size the form states).
  - New statuses `awaiting_confirmation` and `cancelled`.
  - `approve_report` still only approves `awaiting_approval`.
- **TaskStatus widget** (`ui://stockroom/task-status`, React): a progress bar
  and the step text from `get_report_status`, polled every 3 seconds through the
  host until the report is ready. Then it shows the report (revenue, orders, top
  product and customer, and the months as bars). It is attached to
  `generate_sales_report` and `get_report_status`, so ChatGPT shows it on the
  fallback path too.
- **Fallback kept.** `get_report_status` and `approve_report` don't change
  (step 17 removed `start_sales_report`, which duplicated this tool). `get_report_status` also reads task-mode
  reports, so a client without Tasks can follow them.

## 4. Tests (prompt 6)

- A task ID from company B: `tasks/get`, `tasks/update` and `tasks/cancel` all
  answer `-32602`, and B's run keeps going.
- `tasks/cancel` terminates the Workflow instance (status `terminated`) and the
  report is never published.
- A starter removed while the task waits in `input_required`: the task ends
  `cancelled` with "no longer a member". This is checked both when the next
  wait window ends and when a confirmation arrives after the removal.
- Another user in the same company answering the confirmation is refused.
- A client without the extension gets a normal result from
  `generate_sales_report`, and `-32021` from `tasks/get`.
- The status mapping: working → input_required → working → completed, with the
  result.
