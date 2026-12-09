# Step 14 live test: the sales report as an MCP task

Server: `https://learn-mcp-step-14.jennieaussie135-cad.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, where you are the admin. It starts empty and offers sample data (a year of 2025 orders)
the first time you ask about it.

**What to expect in each client.**

- A client that supports the MCP Tasks extension (Claude, generally available since
  2026-11-24) gets a **task** from `generate_sales_report`. It follows the task on its own with
  `tasks/get`, shows the confirmation form when the task asks for one, and gets the report as
  the task's result.
- A client that doesn't declare the extension (ChatGPT, as far as the client matrix says) gets a
  report ID straight away and follows it with `get_report_status`, the step 13 fallback.
- Either way the **TaskStatus** screen shows a progress bar and then the report.

Whether each client used a task is in the logs: `pnpm exec wrangler tail learn-mcp-step-14` prints
`report_task_started` with `as_task: true` or `false` and the client's name.

## 1. Connect

Add the server as a custom connector in Claude (web or Desktop) and in ChatGPT (or the Codex
app). Choose **Create an account instead**, then **Allow**. Use a different email in each client,
so each is its own company. In Claude, use a normal chat, not the Code tab.

## 2. Start a report and watch it

`Generate the sales report for 2025.`

The first time, the assistant says there is no data yet and asks whether to load sample data.
Answer `Yes, load it, then generate the report.`

- **A client with Tasks:** the call returns a task at once, and the client shows it working with
  the server's progress ("Reading orders: page 1 of 2 …"), then the finished report.
- **Claude and ChatGPT today (fallback):** the reply comes at once with a report ID, and the model
  follows it with `get_report_status` (or ask `Check the status of that report.`).
- **Both:** the TaskStatus screen shows the bar moving and then the report.
  - With the sample data the report covers **304 orders** and **PKR 5,382,260**.
  - The best month is December, the top product Desi Ghee 1kg, the top customer Peshawar Traders.

## 3. A report of more than a year: the confirmation (input_required)

`Generate a sales report from July 2024 to December 2025.`

- **A client with Tasks:** the task moves to `input_required` and the client shows a form: "This
  sales report covers 18 months (Jul 2024 to Dec 2025): 304 orders, read in 2 pages. … Build it?"
  with a **Build this report** switch. Yes goes back to working and completes with an 18-month
  report; no ends it **cancelled**, "declined".
- **Claude and ChatGPT today (fallback, seen on 9 December 2026):** neither showed a task form. The
  report waits in **awaiting_confirmation**, and the server gives two other ways to answer:
  - the model asks in chat ("It spans 18 months and covers 304 orders. Should I build it?") and
    calls `confirm_sales_report` with your answer;
  - the progress screen shows **Build this report** and **Cancel it** buttons.
  - Answer yes once and no once: yes builds it, no ends it **cancelled**, "declined".

## 4. Cancel a task

Start another long report (`… from January 2024 to December 2026`) and, while it waits for its
confirmation, stop it: `Cancel that report.` (`cancel_sales_report`, or `tasks/cancel` in a client
with Tasks), or press **Cancel it** on the screen.

- The report is recorded as **cancelled** and its Workflow run is **terminated**.
- Check with `What is the status of that report?`: cancelled, "Cancelled by the person who
  started it".
- In the dashboard, the instance shows **Terminated**.

## 5. Approve and publish (unchanged from step 13)

`Approve the report.` The finished report is published after the server checks again that you
are still an admin.

## 6. Watch the runs in the dashboard

Open https://dash.cloudflare.com/9cad0817f35f6b641a98a44121657c23/workers/workflows and choose
`learn-mcp-step-14-sales-report`. Each report is one instance, named by its report (task) ID.

- A long report shows its steps: `count orders`, `ask to confirm the size`,
  `wait for confirmation 1`, `apply the answer`, `read orders page 1` …
- A cancelled one shows **Terminated**.

## 7. What the tests prove (no live setup needed)

```bash
pnpm exec vitest run test/report-tasks.test.ts
```

- Another company's task ID is refused by `tasks/get`, `tasks/update` and `tasks/cancel` with the
  same answer as an ID that never existed.
- Cancelling terminates the Workflow run.
- A starter removed while the task waits in `input_required` has the task cancelled instead of
  continuing, both when the 10-minute check runs and when an answer arrives after the removal.

## 8. Checks per client

- [ ] The report started at once (a task in Claude, a report ID in ChatGPT)
- [ ] Progress showed while it ran, then the report (TaskStatus screen or text)
- [ ] The 18-month report asked for confirmation (Claude), or waited for it (ChatGPT)
- [ ] Cancelling stopped the run
