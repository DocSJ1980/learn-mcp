# Step 13: Durable jobs with Cloudflare Workflows — notes

**Live MCP URL:** https://learn-mcp-step-13.jennieaussie135-cad.workers.dev/mcp

**Done when:** A user starts a year-end sales report and gets a report ID straight away, the report is built in saved steps in the background, the model can check on it until it is ready, and it is published only after an admin approves it and is still an admin at the moment it is published.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account, say yes when you are offered sample data, then ask for the 2025 year-end report. [LIVE-TEST.md](LIVE-TEST.md) has the prompts and the numbers to expect (304 orders, PKR 5,382,260).

## What I built

Stockroom's managers want a year-end sales report that takes time to build and then waits for a manager to sign it off. A job like that can't live inside one tool call: the call would time out, and anything held in memory is lost if the Worker restarts. So in this step the report became a Cloudflare Workflow inside the same Worker that serves `/mcp`. Each stage is a saved step, so a crash or a redeploy picks the job up where it stopped instead of starting over. As in the earlier steps, the README's prompts did the heavy lifting. I went through them one at a time with Claude, read the plan before any code was written, and then tested the result in Claude and ChatGPT myself.

- **The `generate_sales_report` Workflow** (`SalesReportWorkflow`, deployed as `learn-mcp-step-13-sales-report`) has these steps: `read orders page N` (200 orders a page, added up in SQL), `compute totals`, `save report`, `wait for approval` (`step.waitForEvent`, up to 7 days) and `publish`.
- **`start_sales_report`** writes a `reports` row, starts a run whose instance ID is the report ID, and answers at once. Any member may start one.
- **`get_report_status`** shows the current step, any error with what to do next, and, once the totals exist, a short summary: revenue, orders, best month, top product, top customer and the 12 months. It never returns the raw pages.
- **`approve_report`** (admins only) checks that the report is waiting, records who approved it and sends the approval event to the run.

What I saw in both apps: the report started with an ID in a second. A status check a few seconds later showed it waiting for approval, with PKR 5,382,260 from 304 orders, December as the best month, Desi Ghee 1kg as the top product and Peshawar Traders as the top customer. After I approved it, it was published. In the Cloudflare dashboard the Claude run shows 6 steps completed in about 1 minute 21 seconds of wall time (most of it waiting for me) and only 61 ms of CPU.

## Choices I made

- **The report ID is the Workflow instance ID.** The status and approval tools find the run from the `reports` row, so the row in Neon is the source of truth and the run's own record (kept 3 days on the free plan) is only a cross-check.
- **Adding up happens in SQL, page by page.** Each page step saves only that page's totals (months, products, customers), never raw rows. The saved results stay tiny, and each step spends its time waiting on the database, not on the free plan's 10 ms of CPU per step.
- **Every step is safe to run twice.** Reads are fixed by the saved key of the page before. `compute totals` is a pure function of saved results. Every write is an `UPDATE` of the report's one row that only moves it forward (for example, publish only from `awaiting_approval`). There are no counters, and nothing is ever inserted twice.
- **Retries:** data steps get 4 retries, 10, 20, 40 and 80 seconds apart. If a step still fails, the run records the report as **failed** with the step's name and a plain reason, and the status tool tells the model to start a new report.
- **Approval waits with `step.waitForEvent`, not polling.** A waiting run uses no CPU and doesn't count against the 100 running instances the free plan allows. After 7 days it ends as **expired**.
- **Members can start a report, only admins approve.** Reading sales is something every member does. Publishing is the company's sign-off, so it belongs to admins.
- **One fix from testing.** The first call to ChatGPT's enterprise company failed with a generic "query failed": Hyperdrive answered `58000` because the retailer database was still waking up. The server now reports that as "the database may be waking up, try again" (`isUnavailable` in `src/db.ts`, with a test).

The full plan is in [REPORTS.md](REPORTS.md).

## Tenant isolation

- Every run is started with the step 7 tenant envelope (company, user, request ID) as its params, built from the verified token. The dashboard's "Input params" show it. No tool takes a company or user ID: `start_sales_report` with an `org_id` argument is refused.
- Every step resolves the envelope again and reads and writes through the tenant router, so row-level security applies. An enterprise company's report lives in its own database.
- `reports` carries `org_id`, with row-level security forced (`0018_sales_reports.sql`), and the role-check test makes sure no new table can skip that.
- The status and approval tools look the report up under row-level security first. In `test/reports.test.ts`, B's admin passes A's report ID to both tools and gets "No report … in your company", and A's report stays waiting and unapproved.

## Authority at run time

The approval can come days after the report was built, so the `publish` step checks D1 again just before publishing: the approver must still be an admin and the starter still a member. `test/reports.test.ts` runs real Workflow instances and:
- **demotes the approver between approval and publish:** the approver approves, then is demoted to member before the publish step runs. The report ends as **refused** ("the person who approved it is no longer an admin"), and nothing is published;
- removes the approver before the publish step: refused, "no longer a member";
- removes the person who started the run partway through reading: the run stops as refused before any totals are saved.

To get the demotion in at the right moment, the test makes the publish step's first try fail. The real check then runs on the retry 10 seconds later, after the demotion.

## Retries, tested

Retries can't be forced on the live server without breaking it, so the tests do it with Cloudflare's Workflow test helpers:
- `read orders page 1` fails twice, and the run still reaches "awaiting approval";
- it fails five times, and the report is marked failed with the step and what to do next;
- the approval wait times out, and the report is marked expired.

```bash
pnpm exec vitest run test/reports.test.ts -t "retries a failed step|keeps failing"
```

## Files

- `src/report-workflow.ts` (the Workflow), `src/sales-report.ts` (schemas, SQL, adding up, what the tools say), the three tools in `src/server.ts`
- `db/migrations/0018_sales_reports.sql`
- `test/reports.test.ts`
- `REPORTS.md`, `LIVE-TEST.md`
- `.github/workflows/step-13.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 541 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP13_DATABASE_URL for production
pnpm run deploy              # also registers the Workflow learn-mcp-step-13-sales-report
pnpm exec wrangler workflows instances list learn-mcp-step-13-sales-report
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of my screenshots for that client at full size, three to a row, read left to right and top to bottom.

**`claude.png`** (Claude Desktop, alice@aliceretail.test, company "Aliceretail", shared plan):

1. Row 1: sign-up with the demo banner; "Allow access?" for Aliceretail; Claude's "One last check".
2. Row 2: "show me latest orders" answered with no data and an offer, then the sample data loaded (304 orders); **the report started** (`rpt_9a160959…`) without waiting, the **status check** showing it ready and awaiting approval with PKR 5,382,260 from 304 orders, best month December, top product Desi Ghee 1kg and top customer Peshawar Traders, then **"approve the report"** with the approval sent; and the **run in the Cloudflare dashboard**: status Completed, 6 steps (`read orders page 1`, `read orders page 2`, `compute totals`, `save report`, `wait for approval`, `publish`), the tenant envelope as input params, and the output `"status": "published"`.

**`chatgpt.png`** (ChatGPT, bilal@bigretail.test, company "Bigretail", enterprise plan with its own database):

1. Row 1: adding the server as a custom MCP server; sign-up with the enterprise plan chosen; "Allow access?" for Bigretail.
2. Row 2: the first "list my latest orders" failing while the database woke up (the fix above), then the demo data loaded; **the report started** (`rpt_98b73805…`) and the **status check** showing awaiting admin approval with the same summary; the monthly revenue chart, then "approve the report" with ChatGPT asking to allow the call.
3. Row 3: **approval submitted**, then the status checked again: **published**, approved and published on 9 December 2026.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** A Workflow can run the same code more than once when it resumes, so the only thing it remembers is what each step returned. Anything that changes data has to sit inside a step and give the same result if it runs again.
**Hard:** Testing that a demoted approver can't publish, because the run moves on the moment the approval arrives. I got past it by making the publish step's first try fail in the test, so the demotion lands in the 10 seconds before the retry.
**Next on my own:** Step 14's MCP Tasks, from the MCP specification's Tasks page, to see how the same long job can be followed with a standard task instead of my own status tool.
