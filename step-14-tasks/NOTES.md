# Step 14: Long-running work with Tasks — notes

**Live MCP URL:** https://learn-mcp-step-14.jennieaussie135-cad.workers.dev/mcp

**Done when:** A user asks for a sales report and gets a task back at once. The task shows real progress while the step 13 Workflow reads the orders. A report longer than a year stops to ask the person who started it to confirm its size, and the task can be cancelled, which also stops the Workflow run. A client without Tasks still gets the same report through ordinary tools.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account and say yes when you are offered sample data. Then ask `Generate the sales report for 2025.` and `Generate a sales report from July 2024 to December 2025.` [LIVE-TEST.md](LIVE-TEST.md) has the prompts and the numbers to expect (304 orders, PKR 5,382,260).

## What I built

In step 13 the year-end report already ran as a Workflow, but the model had to keep asking my own `get_report_status` tool how it was going. MCP now has a standard way to do this, the Tasks extension: a tool call can answer with a task, and the client follows it with `tasks/get`, answers its questions with `tasks/update`, and stops it with `tasks/cancel`. In this step I put the step 13 Workflow behind that. As before, the README's prompts did the heavy lifting. I went through them one at a time with Claude, read the plan in [TASKS.md](TASKS.md) before any code, and tested both apps myself.

- **`generate_sales_report`** takes a year, or a range of months (`from_month`, `to_month`, up to 36). It records the report and starts the Workflow.
  - If the client says it supports Tasks, the tool answers with a task: the report ID as the task ID, status `working`, and a 3-second poll interval.
  - Otherwise it answers with the report ID, as in step 13.
- **`tasks/get`** turns the report row into the task's state:
  - **working**, with "Reading orders: page x of y (z%)";
  - **input_required**, with a confirmation form;
  - **completed**, with the report as the result;
  - **failed** or **cancelled**, with the reason.
- **Progress is real.** The Workflow counts the orders first, then saves how many pages it has read after each page.
- **The confirmation (input_required).** A report of more than 12 months waits in a `step.waitForEvent` until its starter says yes or no. The form says how big it is: "This sales report covers 18 months (Jul 2024 to Dec 2025): 304 orders, read in 2 pages. … Build it?"
- **Cancelling** marks the report cancelled first, then calls `terminate()` on the Workflow run. Even if the terminate failed, the run couldn't publish anything.
- **A TaskStatus widget** (`widgets/task-status.tsx`) shows a progress bar and the current step, then the summary and a month chart. It is linked from `generate_sales_report` and `get_report_status`.

**What I found when I tested it.** Neither Claude nor ChatGPT showed a task form on 9 December 2026. My first 18-month report in Claude sat waiting for a form I never saw, and Claude got round it by starting two 12-month reports. So I added a fallback that uses the same checks as the task methods:
- **`confirm_sales_report`** sends the answer to a waiting report. The model asks me in chat, then calls it with my answer.
- **`cancel_sales_report`** stops a report in progress.
- **Build this report** and **Cancel it** buttons on the progress screen.

After that it worked in both apps:
- Claude asked "Should I build it, or stop it?" in chat. I said build it once and cancel it once.
- In ChatGPT I used the buttons.

## Choices I made

- **Report ID = task ID = Workflow instance ID.** The `reports` row in Neon is the source of truth. The run's own record (kept 3 days on the free plan) is only a cross-check, for example to spot a run that errored before it could update the row.
- **The server, not the model, decides whether to answer with a task.** It answers with one only when the client declares `io.modelcontextprotocol/tasks` in the request. A client without it gets a normal result, and `tasks/get` from it is refused with -32021. Each start is logged as `report_task_started` with `as_task`, so the logs show which clients really use tasks.
- **The SDK has no server side for the 2026 Tasks extension.** `@modelcontextprotocol/ext-tasks` is for clients only, so I registered the capability and the three methods myself with `setRequestHandler`. One surprise: the SDK moves `inputResponses` out of the params and into the request context, so `tasks/update` reads it from there.
- **Confirm above 12 months, with a 36-month cap.** A year is the normal report, so it shouldn't ask. Longer ones cost more reads, so the person who started it decides. The wait comes in 10-minute windows for up to 24 hours, so a removed starter is noticed within 10 minutes and the run doesn't sit there.
- **Who may do what.** Only the starter can answer the confirmation. The starter or a company admin can cancel. Any member can start a report and see its status, as in step 13.
- **Publishing still needs an admin's approval** (step 13). A completed task means the report is built and waiting for approval, not published.

## Tenant isolation

- The task ID is looked up inside the caller's company transaction, so row-level security hides every other company's report. `tasks/get`, `tasks/update` and `tasks/cancel` answer another company's ID exactly as they answer an ID that never existed ("Task not found"), and its run is never touched. `confirm_sales_report` and `cancel_sales_report` do the same.
- Every Workflow run carries the tenant envelope from the verified token. No tool or task method takes a company or user ID.
- Tested in `test/report-tasks.test.ts`:
  - "refuses another company's task ID in tasks/get, tasks/update and tasks/cancel exactly like an unknown one";
  - "cancel_sales_report terminates the run; another company's report looks like an unknown one".
- The cross-tenant suite from step 7 also covers the new tools.

## Authority at run time

A report can wait a long time for its confirmation, so the run checks D1 again before acting on it. Tested in `test/report-tasks.test.ts` with real Workflow runs:
- **The starter is removed while the task waits in `input_required`.** When the wait window ends, the run finds the starter gone and the task ends **cancelled** instead of continuing.
- **The starter is removed before a late answer arrives.** The run checks again when the answer comes and cancels instead of building.
- **A removed starter** can no longer reach their task at all.

## Client support

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 9 December 2026) shows no Tasks support for Claude (web), Claude Desktop or ChatGPT. That matches what I saw:
- Both apps called `generate_sales_report` and followed the report with `get_report_status`.
- Neither showed a task form.
- The rest of the server works in both. The task path is covered by the tests, which play a 2026-07-28 client that declares Tasks.

## Files

- **New:** `src/report-tasks.ts`, which holds the Tasks extension, the task mapping and the actions shared with the fallback tools.
- **Changed:** `src/report-workflow.ts` gained the count, the progress and the confirmation, and `src/sales-report.ts` gained periods, progress and the confirmation SQL.
- **Server:** the new tools are in `src/server.ts`.
- **Database:** `db/migrations/0019_report_tasks.sql` adds the period, the progress, the confirmation and the new statuses.
- **Widget:** `widgets/task-status.tsx`.
- **Tests:** `test/report-tasks.test.ts`.
- **Docs:** `TASKS.md` (the plan) and `LIVE-TEST.md`.
- **CI:** `.github/workflows/step-14.yml`, at the repo root.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 570 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP14_DATABASE_URL for production
pnpm run deploy              # also registers the Workflow learn-mcp-step-14-sales-report
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of my screenshots for that client at full size, three to a row, read left to right and top to bottom.

**`claude.png`** (Claude Desktop, alice@aliceretail.test, company "Aliceretail"):

1. **Row 1:** sign-up with the demo banner, "Allow access?", and Claude's "One last check".
2. **Row 2:** the latest orders with sample data. **The 2025 report started** and showed on the TaskStatus screen at 100%, waiting for an admin to approve it: PKR 5,382,260 from 304 orders, best month December, top product Desi Ghee 1kg, top customer Peshawar Traders. Then the status check and Claude's summary.
3. **Rows 3 and 4:** **the 18-month report** (Jul 2024 to Dec 2025). Claude asked "It spans 18 months and covers 304 orders. Should I build it, or stop it?" I answered "build it", Claude called `confirm_sales_report`, and the report finished with the 18-month chart.
4. **End of row 4 and row 5:** **a 36-month report** (Jan 2024 to Dec 2026). I answered "cancel it", and the report ended **cancelled**: "The person who started the report declined to build a report this size."

**`chatgpt.png`** (ChatGPT):

1. **Row 1:** adding the server as a custom MCP server, "Allow access?", then the 2025 report after the sample data loaded, on the TaskStatus screen.
2. **Row 2:**
   - The sample data summary and the 2025 report running.
   - **The 18-month report** waiting for confirmation, with the **Build this report** and **Cancel it** buttons. Built, it showed the 18-month chart.
   - **A 36-month report** waiting for confirmation with the same buttons.
3. **Row 3:** after **Cancel it**, the 36-month report **cancelled**, "declined".

## Practice

I will review those later from step 1.

## Reflection

**Learned:** A task is only a standard way to look at work that runs somewhere else. My Workflow and its report row stayed the same, and Tasks just turned that row into working, input_required, completed or cancelled.
**Hard:** Neither Claude nor ChatGPT showed the task's confirmation form, so my first long report waited for an answer I couldn't give. I got past it by adding a confirm tool and buttons on the progress screen, using the same checks as the task methods.
**Next on my own:** Step 15's Events, from the MCP specification, to see how the server can tell the client the report is ready instead of the client asking.
