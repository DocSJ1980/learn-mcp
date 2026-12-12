# Year-end sales reports with Cloudflare Workflows (step 13)

The plan from prompt 2, kept up to date as the step is built.

## Durable execution in plain words

- **Durable execution.** A job is written as a list of named steps. When a step finishes, Cloudflare saves what it returned. If the Worker crashes, is redeployed or a step fails, the job carries on from the last saved step instead of starting again.
- **Workflow and instance.** The Workflow is the class (`SalesReportWorkflow`). An instance is one run of it, with its own ID and status. Any copy of the Worker can look an instance up by its ID, so nothing about the job lives in a Worker's memory (lesson 17.4).
- **Steps (`step.do`).** `step.do("read orders page 2", config, fn)` runs `fn` once and saves its result. When the run resumes, a step that already finished is not run again: its saved result is handed back. So all real work, and every side effect, goes inside a step. Code outside steps can run more than once.
- **Retries.** A step that throws is tried again, with the limit, delay and backoff in its config. Because it can run twice, every step must be **idempotent**: running it again gives the same result and doesn't double anything.
- **`step.sleep`.** Pauses the run for a time ("10 minutes", up to a year). A sleeping instance uses no CPU.
- **`step.waitForEvent`.** Pauses the run until something outside sends it an event of a given type (`instance.sendEvent({ type, payload })`), or a timeout passes, when it throws. An event sent before the run reaches the wait is buffered. Like sleeping, waiting uses no CPU and doesn't count against the concurrency limit.

## The Workflow: `generate_sales_report`

Class `SalesReportWorkflow`, binding `SALES_REPORTS`, Workflow name `learn-mcp-step-15-sales-report` (the step number keeps it apart from later steps' copies). Its params are the step 7 tenant envelope plus the report:

```ts
{ tenant: { orgId, userId, requestId }, reportId: "rpt_…", year: 2025 }
```

The instance ID **is** the report ID, so the status and approval tools find the run from the `reports` row.

| # | Step | What it does | What it saves | Why a retry is safe |
| --- | --- | --- | --- | --- |
| 1 | `read orders page N` (N = 1, 2, …) | Re-checks the starter is still a member, then reads the next 200 orders of the year after the last key (keyset on `order_date, order_id`), and adds them up in SQL by month, product and customer. Sets `current_step` on the report. | That page's partial totals and the key to start the next page from. Small (well under the 1 MiB step limit). | A read; the `current_step` update writes the same value. The page is fixed by the saved key of the page before. |
| 2 | `compute totals` | Merges the pages' partial totals: 12 months, top 10 products and customers (the rest as "others"), revenue, orders, lines. | The finished totals. | Pure function of saved results; no database. |
| 3 | `save report` | Writes the totals to the report's row in Neon and sets it to `awaiting_approval`. | Nothing big. | `UPDATE … WHERE report_id = $1`: the same row, the same values. |
| 4 | `wait for approval` (`step.waitForEvent`, type `approval`, timeout 7 days) | Pauses until `approve_report` sends the event. | The approver's ID from the event. | Not a `step.do`; the engine records the event once. |
| 5 | `publish` | Re-checks **now**, in D1, that the approver is still an admin and the starter is still a member of the company. If so, marks the report `published` with who approved it and when; if not, marks it `refused` with the reason. | The outcome. | `UPDATE … WHERE status = 'awaiting_approval'`: a second run changes nothing. |
| – | `record failure` / `record expiry` | If a step still fails after its retries, or no approval comes in 7 days, the report is marked `failed` (with the step and a plain reason) or `expired`. | – | Same kind of guarded `UPDATE`. |

Every step that touches data runs through the tenant router (`forTenant`) with the context resolved from the envelope, so row-level security applies, and an enterprise company's report reads and writes its own database.

Step config: up to 4 retries, starting at 10 seconds, exponential backoff, 1-minute timeout. A sleeping Neon compute wakes in a few seconds, so the first retry usually succeeds.

## The tools

| Tool | Who | What it does | Annotations |
| --- | --- | --- | --- |
| `generate_sales_report` | anyone in the company | Starts the report (step 14; until step 17 `start_sales_report` did this for one year and was then removed as a duplicate). Writes a `reports` row, creates the Workflow instance with the envelope as params, and returns a task or the report ID at once. Input: `year`, or `from_month` and `to_month`. | write, not destructive, not idempotent (each call is a new run) |
| `get_report_status` | anyone in the company | The report's status, current step, any error with what to do next, and, once computed, a short summary (revenue, orders, best month, top product and customer). Leave `report_id` out for the latest report. Never the raw pages. | read-only |
| `approve_report` | admins only | Checks the report is this company's and is `awaiting_approval`, then sends the `approval` event with the approver's ID from the verified token. | write, not destructive, idempotent |

Both write tools count against the per-user write limit from step 11. On a demo server, `generate_sales_report` offers sample data to an empty company, like the other data tools.

## Data: migration `0018_sales_reports.sql`

One table, `reports`, keyed `(org_id, report_id)`, with `started_by`, `year`, `status` (`running`, `awaiting_approval`, `published`, `refused`, `failed`, `expired`), `current_step`, `totals jsonb`, `approved_by`, `approved_at`, `published_at`, `reason`, timestamps. Row-level security forced, as on every business table; the connector may `SELECT`, `INSERT` and `UPDATE`, never delete.

## Tenant isolation and authority at run time

- No tool takes a company or user ID. The envelope comes from the verified context.
- The status and approval tools look the report up in Neon under row-level security first. Another company's report ID finds no row, so the tool answers "no such report" and never touches the instance.
- The run re-checks the starter's membership before every data step, and the publish step re-checks both people right before publishing. A test demotes the approver after approving and before the publish step runs, and the report is refused, not published.

## Limits and cost (Workers Free)

- 3,000 Workflow steps a day; a report for one year of demo data is about 6 steps.
- 10 ms of CPU per step. The adding-up happens in SQL, so each step mostly waits on the database, which doesn't count.
- 100 instances running at once; a waiting instance doesn't count.
- Finished runs' state is kept for 3 days; the report itself stays in Neon.
- No new Hyperdrive config: the Workflow uses the step's two existing bindings.

## Watching runs

Cloudflare dashboard → Workers & Pages → Workflows → `learn-mcp-step-15-sales-report`: each instance with its status, and each step with its output, retries and timing. Or `pnpm exec wrangler workflows instances list learn-mcp-step-15-sales-report`.
