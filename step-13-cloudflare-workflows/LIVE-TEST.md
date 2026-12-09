# Step 13 live test: year-end sales reports as a durable Workflow

Server: `https://learn-mcp-step-13.jennieaussie135-cad.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, where you are the admin. It starts empty and offers sample data (a year of 2025 orders)
the first time you ask about it.

## 1. Connect

Add the server as a custom connector in Claude (web or Desktop) and in ChatGPT (or the Codex
app). Choose **Create an account instead**, then **Allow**. Use a different email in each client,
so each is its own company. Use a normal chat, not Claude's Code tab.

## 2. Start a report

`Start the year-end sales report for 2025. Tell me the report id and stop; don't wait for it.`

The first time, the assistant says there is no data yet and asks whether to load sample data.
Answer `Yes, load it, then start the report.` The reply comes at once with a report id
(`rpt_…`) and status **running**.

## 3. Check on it until it is ready

`Check the status of that report.` Repeat after a few seconds if it is still running: the step
moves from "reading orders, page 1" to **awaiting approval**, with a summary: revenue, orders,
best month, top product and top customer for 2025. With the sample data the report covers
**304 orders** (read in 2 pages of up to 200) and **PKR 5,382,260** of revenue.

## 4. Approve it

`Approve the report.` The server checks you are still an admin, sends the approval to the waiting
run, and the run checks again just before publishing. Then:

`Check the report's status again.` It is now **published**, with the time it was published.

`Approve it again.` Nothing changes: the report is already published.

## 5. Watch the run in the dashboard

Open https://dash.cloudflare.com/9cad0817f35f6b641a98a44121657c23/workers/workflows and choose
`learn-mcp-step-13-sales-report`. Each report is one instance, named by its report id. Open one to
see its steps (`read orders page 1`, `compute totals`, `save report`, `wait for approval`,
`publish`), each with its output, tries and timing. A run waiting for approval shows **Waiting**.

From a terminal, the same list: `pnpm exec wrangler workflows instances list learn-mcp-step-13-sales-report`.

## 6. See a failed step being retried

Retries can't be forced on the live server without breaking it, so they are proven by the tests,
which run real Workflow instances in the local Workers runtime and make a step fail on purpose:

```bash
pnpm exec vitest run test/reports.test.ts -t "retries a failed step|keeps failing"
```

The first test fails `read orders page 1` twice and the run still finishes; the second fails it
five times, and the report is marked **failed** with the step and what to do next. On the live
server, a step that had to be retried shows more than one try in the dashboard's step view.

## 7. Checks per client

- [ ] The report started at once with a report id
- [ ] The status moved from running to awaiting approval, with a summary
- [ ] Approving published it, and approving again changed nothing
