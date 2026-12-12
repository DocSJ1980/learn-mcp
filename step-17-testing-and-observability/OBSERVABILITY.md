# Where to look when something breaks

The step 17 server writes three kinds of evidence. This page says what each one holds, where to find
it, and which one to open first for the problems Stockroom's users actually report.

## What the server records

| Evidence | What it holds | Where |
| --- | --- | --- |
| **Tool-call log line** (`event: "tool_call"`) | One per tool call: `tool`, `org`, `user`, `request`, `trace`, `duration_ms`, `outcome` (`ok`, `confirm_asked`, `refused`, `forbidden`, `rate_limited`, `error`, `failed`) and `error_type` (a class name or code, never a message) | Workers Logs (`console.log` for ok, `console.error` for the rest) |
| **Other structured lines** | `tenant_db` (which database a company reached), `screen_check` (whether the client showed a widget), `import_*`, `report_*`, `events_*`, `demo_company_provisioned`, `oauth_client_registered`, and the `*_failed` lines from step 6 on | Workers Logs |
| **Traces** | Cloudflare's automatic spans for the request, every `fetch`, D1, KV, Durable Object, queue and Workflow binding call, plus the custom spans below | Workers traces |
| **Audit log** | One row per tool call in Neon (`audit_log`, step 16): who, which tool, when, outcome, duration. Kept for the company, not for debugging | Neon, through `pnpm db:...` scripts or the SQL editor |
| **Metrics** | Requests, errors, CPU time and wall time per Worker, queue backlog, Workflow runs | Dashboard: Workers & Pages → `learn-mcp-step-17` → Metrics |

### Custom spans (`src/observability.ts`)

| Span | Around | Attributes (ids and counts only) |
| --- | --- | --- |
| `tool <name>` | The whole tool call, from the call limit to the audit row | `mcp.tool`, `stockroom.org`, `stockroom.request` |
| `db.transaction` | Each Neon transaction, through Hyperdrive (`src/tenant-router.ts`) | `db.binding`, `db.tier`, `db.read_only`, org, request |
| `queue.send order-imports`, `queue.send events` | Sending import batches and event pokes | message count, request |
| `workflow.create sales-report` | Starting a report Workflow | `workflow.instance` (the report id), org, request |
| `queue.consume <queue>` | Each queue batch, which Cloudflare runs as a separate trace | `messaging.destination`, message count, `stockroom.origin_requests`, `stockroom.origin_traces` |

A queue consumer and a Workflow run outside the request that started them, so they are separate
traces. Cloudflare doesn't link traces by itself, so every queue message and Workflow run carries the
starting request's `requestId` and `traceId` in its tenant envelope, and the consumer span records
them. To follow an import end to end: find the `tool_call` line for `bulk_import_orders`, take its
`trace`, then search consumer spans whose `stockroom.origin_traces` contains it.

### What is never recorded

No log line or span attribute holds a tool's arguments, a customer or product name, an email, a
token, a connection string, a SQL query or a row. `test/observability.test.ts` fails if a tool call's
question, an invited email or a user's own email shows up in any log line, and the tool-call line has
a fixed set of keys, so a new field needs a deliberate change to `src/observability.ts`.

## Where to look first

| Symptom | First look | Then |
| --- | --- | --- |
| "The tool said done but nothing was saved" | `tool_call` lines for that user and tool: is `outcome` `ok`, `confirm_asked` (the user never confirmed) or `refused`? | The trace: did `db.transaction` run with `db.read_only: false`? |
| A tool is slow | The trace: which span holds the time? Waiting before `db.transaction` starts points at Hyperdrive or a sleeping Neon branch (book 19.17); time inside it is the query | Metrics: CPU vs wall time |
| An import never finishes | `tool_call` for `bulk_import_orders`, then `queue.consume learn-mcp-step-17-order-imports` spans with its trace, then `import_*` lines | The dead-letter queue (`learn-mcp-step-17-order-imports-dlq`) and `get_import_status` |
| A report is stuck | `workflow.create sales-report` span (its `workflow.instance` is the report id) | Dashboard: Workflows → `learn-mcp-step-17-sales-report` → the instance's step history |
| "Claude didn't show the table" | `screen_check` lines: did the client say it supports MCP Apps? | The manual pass in `evals/MANUAL-PASS.md` |
| The model picked the wrong tool | Not in the logs: run `pnpm evals` (`evals/RESULTS.md`) | Change the tool's description, re-run the evals |
| One company sees an error others don't | `tool_call` lines filtered by `org`, and `tenant_db` lines: is it the enterprise database? | The tenant router (`src/tenant-router.ts`) |
| Sign-in fails | Invocation logs for `/api/auth/*` and `oauth_client_registered` lines | `test/auth.test.ts` against the same flow |

## Commands

Claude runs these; you approve each one (`docs/cloudflare-cli-with-your-agent.md`).

```bash
# Live logs while you try a tool in Claude or ChatGPT
npx cf observability tail --worker learn-mcp-step-17

# Saved logs, metrics and traces (the three queries below)
npx cf o11y telemetry query --help
```

The queries that worked against the live server. `$FROM` and `$NOW` are milliseconds since 1970
(`date +%s000`); a body is JSON because `cf` takes the filters and calculations only through `--body`.

```bash
# Logs: every tool_call line in the last hour
npx cf o11y telemetry query --body '{"queryId":"tool-calls","view":"events","limit":20,
  "timeframe":{"from":'$FROM',"to":'$NOW'},
  "parameters":{"needle":{"value":"tool_call"},
    "filters":[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"learn-mcp-step-17"}]}}'

# Metrics: calls and p95 duration per tool and outcome
npx cf o11y telemetry query --body '{"queryId":"tool-metrics","view":"calculations","chart":false,
  "timeframe":{"from":'$FROM',"to":'$NOW'},
  "parameters":{"filters":[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"learn-mcp-step-17"},
                           {"key":"event","operation":"eq","type":"string","value":"tool_call"}],
    "calculations":[{"operator":"count","alias":"calls"},{"operator":"p95","key":"duration_ms","keyType":"number","alias":"p95_ms"}],
    "groupBys":[{"type":"string","value":"tool"},{"type":"string","value":"outcome"}]}}'

# Traces: the latest requests, then every span and log of one trace by its id
npx cf o11y telemetry query --body '{"queryId":"traces","view":"traces","limit":5,"timeframe":{"from":'$FROM',"to":'$NOW'},
  "parameters":{"filters":[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"learn-mcp-step-17"}]}}'
npx cf o11y telemetry query --body '{"queryId":"one-trace","view":"events","limit":40,"timeframe":{"from":'$FROM',"to":'$NOW'},
  "parameters":{"needle":{"value":"<trace id from a tool_call line>"}}}'
```

## What the live server showed (12 December 2026, after the eval runs)

**Metrics, last hour** (from the metrics query above):

| Tool | Outcome | Calls | p95 ms |
| --- | --- | --- | --- |
| answer_business_question | ok | 6 | 789 |
| describe_schema | ok | 2 | 949 |
| search_sales_policy | ok | 2 | 1,109 |
| list_company_members | ok | 2 | 448 |
| list_recent_events | ok | 2 | 671 |
| list_my_companies | ok | 2 | 506 |
| get_company_settings | ok | 2 | 1,787 |
| answer_business_question | error | 1 | 784 |
| load_sample_data | ok | 1 | 3,617 |

These are small numbers (N = 20 calls from the eval account), so the p95 is close to the slowest
single call; `get_company_settings` was slow once because its KV cache was still empty.

**One trace, end to end.** The `tool_call` line for `describe_schema` carried trace
`da0f1438002286145945d9ae5eb7ba1b`. Its spans, in order: `POST /mcp` (the request), `d1_all` and
`d1_first` (Better Auth checking the token and membership in D1), `tool describe_schema` (our span,
with `mcp.tool` and `stockroom.org`), `ratelimit_run` (the call limit), `db.transaction` read-only on
`HYPERDRIVE` (the tool's query) with its `connect`, then a second `db.transaction` that writes the audit
row. 1.4 seconds in all, 10 spans.

**Two things the logs taught me, both fixed:**

- **A false error on every request.** Each request logged `pg_client_error` at error level with no
  code: the Postgres client reporting its socket closing after the work was already done. An error
  line on every call hides the real ones, so `src/db.ts` now stops listening for errors once the
  transaction is finished, and the line carries the error type when it does fire. After the redeploy,
  a run of 9 tool calls logged no `pg_client_error` at all.
- **An error with no useful type.** The one `answer_business_question` error was the eval script's
  empty-company probe answering `NO_DATA`, but the line said only `error_type: "error"`. A tool error
  that starts with a code (`NO_DATA:`, `RATE_LIMITED:`) now logs that code (`errorCodeOf` in
  `src/observability.ts`, with a test that only the code is kept, never the rest of the text).

In the dashboard: **Workers & Pages → learn-mcp-step-17 → Observability** has Logs (filter by
`$metadata` fields or by `tool`, `org`, `outcome`), Traces (open one and expand its spans), and
Metrics. How long logs and traces are kept depends on the plan: see [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
