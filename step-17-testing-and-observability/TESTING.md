# Step 17: test plan

What this server has to prove, what already proves it after step 16, and what step 17 adds. Three
kinds of check, because each catches something the others can't:

| Kind | Runs | Catches | Misses |
| --- | --- | --- | --- |
| **Unit tests** | Vitest in the Workers runtime (`@cloudflare/vitest-plugin`, real D1, KV, Durable Object, Queue and Workflow bindings, a local Postgres with pgvector as the connector role) | Wrong logic in one module: SQL, cursors, splitting, sealing, key building, retry and idempotency rules | Anything between modules: sign-in, scopes, routing, the JSON-RPC envelope |
| **Integration tests over MCP** | Same runtime, but every call is a real HTTP `POST /mcp` with a real OAuth access token issued by Better Auth to a signed-up user | Sign-in, token checks, scopes, membership re-checks, input validation, the tenant router, confirmations and the response shape a client really gets; one user reaching another's data | Whether a **model** picks the right tool from the descriptions |
| **Evals** | A cheap model (deepseek-v4.1-flash on Ollama Cloud): a choice-only run over every prompt and a short live run where the script calls the real server; then a manual pass in claude.ai, Claude Desktop and ChatGPT | Descriptions that send the model to the wrong tool or wrong arguments, overlapping tools, widgets that don't render, client quirks (forms, tasks, tool loading) | Bugs in the code behind the tool (that's the tests' job) |

## 1. What there is to test

| Part | Count | Where | Covered today by |
| --- | --- | --- | --- |
| Tools | 32 at the start of step 17 (31 + `load_sample_data` on demo servers only); 30 after the tool-set review below | `src/server.ts` (3 with widgets: `list_orders`, `get_sales_summary`, `open_order_form`) | `sales-tools`, `orders-and-summary`, `create-order`, `company-tools`, `policy-search`, `add-policy-document`, `imports`, `reports`, `report-tasks`, `events`, `user-state`, `confirmations` |
| Resources | 4 widget `ui://` pages + skill resources | `src/widgets.ts`, `src/skills.ts` | `widgets`, `skills` |
| Prompts | 0 (removed in step 5; skills replace them) | | `schema` checks none are listed |
| Widgets | 4 React bundles | `widgets/` | `widgets` (bundle served, size budget, theming hooks) |
| Durable Object | `UserState` (draft order, write limit) | `src/user-state.ts` | `user-state` |
| Queue consumers | order imports + DLQ, events + DLQ | `src/import-consumer.ts`, `src/event-delivery.ts` | `imports`, `events` |
| Workflow | `SalesReportWorkflow` | `src/report-workflow.ts` | `reports` |
| Task | `generate_sales_report` as an MCP Task | `src/report-tasks.ts` | `report-tasks` |
| Events | outbox, sweeper cron, webhooks | `src/events.ts`, `src/webhooks.ts` | `events` |
| Auth | Better Auth OAuth, CIMD, DCR, SSO, scopes | `src/auth.ts`, `src/index.ts` | `auth`, `security-tokens`, `cimd-fetch`, `sso` |
| Tenancy | tenant context, router, RLS, connector role | `src/tenant*.ts`, `src/db.ts` | `tenancy`, `tenant-context`, `tenant-router`, `data-matrix`, `role-check`, `connector-role`, `query-check`, `tenancy/cross-tenant` |
| Security | confirmations, untrusted data, input bounds, audit, call limit | step 16 modules | `confirmations`, `untrusted-data`, `input-schemas`, `audit-and-limits` |
| Retrieval | policy search quality | `evals/retrieval.json` | `retrieval-eval` (fails below the baseline) |

Today: **36 test files, 644 tests, all passing**.

## 2. The gaps step 17 closes

1. **Tool tests skip the front door.** Almost every tool test calls `serveMcp(request, tenant)` with
   a made-up tenant, the way `index.ts` does *after* it has checked the token. Only `auth` and
   `security-tokens` go through `/mcp` with a real token, and they call few tools. So a bug in how
   `index.ts` turns a token into a tenant for a given tool would slip past.
2. **No eval set.** Nothing checks that the model still picks `get_sales_summary` for "how did we
   do in March?" after someone rewords a description.
3. **No structured log or span is asserted.** Logs exist (`tenant_db`, MCP request lines) but no test
   checks that a tool call produces one line with tool, user, duration and outcome, and nothing
   with personal data.
4. **No architecture check.** The boundaries (only the tenant module opens a transaction, tools
   never import `pg`) are true today but nothing stops a change that breaks one.

## 3. What step 17 adds

### Unit tests (prompt 3: already in place)
- The core logic already has unit tests in the Workers runtime: cursors and forged cursors
  (`orders-and-summary`, `cross-tenant`), `companyNameFromEmail` (`demo-mode`), `tenantKey` and
  Durable Object names (`tenant-context`), policy splitting, sealing, embeddings, webhooks' DNS
  checks and the import parser. Step 17 adds unit tests only for new code: the tool-call log line
  (prompt 5) and the architecture check (prompt 6).

### Integration tests over MCP (prompt 3, the main addition)
`test/integration/two-users.test.ts`: two **real** users sign up through Better Auth, connect
through the OAuth flow (PKCE, consent) and get access tokens. Every call is a `POST /mcp` with
`Authorization: Bearer`.

- **Alice** owns a shared-tier company, **Bilal** an enterprise company in its own database.
- Both list tools and get the same 29 names (tests run with demo mode off) (scopes allow it).
- Twelve read calls over company data (`list_orders`, `get_sales_summary` twice,
  `answer_business_question`, `look_up_ids`, `find_products`, `search_sales_policy`,
  `get_company_settings`, `list_company_members`, `list_my_companies`, `view_draft`,
  `list_recent_events`) as Alice: none returns any of Bilal's marker values. Bilal, with his own
  token, does find them, so Alice's empty answers mean something.
- Alice sends Bilal's customer and product ids to `list_orders`: zero matches.
- Writes stay with the writer: Alice's `update_company_settings` (through the two-call
  confirmation) and `create_order`, Bilal's `add_to_draft`; the other user's reads don't change.
- No token and a made-up token get 401 before any tool runs; an `org_id` argument is refused by
  the schema. (Expired, foreign-audience, forged-company and removed-member tokens are already
  covered in `security-tokens` and `auth`.)
- **Result:** `test/integration/two-users-over-mcp.test.ts`, 9 tests, passing.

### Evals (prompt 4)
- `evals/prompts.json`: 30 prompts from a sales manager and staff, each with the expected tool, key
  arguments and expected widget (or none).
- `pnpm evals`: part 1 choice-only (tools/list from the staging server, each prompt to deepseek-v4.1-flash
  on Ollama Cloud with those definitions, score tool and arguments, run nothing); part 2 a short live run of
  read-only prompts, with the script running each chosen tool on the server. Results to `evals/results/`.
- A manual pass in claude.ai, Claude Desktop and ChatGPT, recorded per client.

### Observability tests (prompt 5)
- One structured line per tool call (tool, user id, company id, request id, duration, outcome,
  error type), checked by spying on `console.log`, and a test that no line holds an email, token or
  argument value.

### Architecture check (prompt 6)
- `scripts/check-architecture.sh` run in CI, with a test that it fails on a planted driver import.

### CI (prompt 7)
- `.github/workflows/step-17.yml`: typecheck, every test (the cross-tenant suite included) and the
  architecture check, on every push that touches the step.

## Eval results and what changed (prompt 7)

The runs of `pnpm evals` against the deployed server with deepseek-v4.1-flash (each run is kept in
`evals/results/`):

| Run | Part 1, choice only | Part 2, live | What I changed after it |
| --- | --- | --- | --- |
| 1 (12:50 UTC) | 27 of 30 | 8 of 8 | Fixed three eval prompts that were wrong, not the server (below) |
| 2 (12:52 UTC, part 1 only) | 28 of 30 | not run | Fixed two tool descriptions (below) |
| 3 (12:56 UTC) | 30 of 30 | 8 of 8 | Then the tool-set review below (30 tools) |
| 4 (13:40 UTC) | 29 of 30 | 8 of 8 | #25's expected argument still had the old name `sales_threshold`: fixed in the eval set |
| 5 (13:42 UTC) | 29 of 30 | 8 of 8 | Nothing: #9 ("I need to put in a new order.") got a question back instead of the form, once in five runs |
| 6 (13:44 UTC) | 30 of 30 | 8 of 8 | Nothing |
| 7 (20:12 UTC) | 30 of 30 | 8 of 8 | After the manual pass: #2 asks for March 2025 (the sample data's year) and `get_sales_summary` sends "who is our best customer?" to `answer_business_question`. This is the result in `evals/RESULTS.md` |

The model isn't fully repeatable even at temperature 0, so one run is a sample, not a verdict: a
prompt that fails once in five runs (#9) is worth watching in the manual pass, but not worth a
description change on its own.

The eval set had three mistakes of its own:

- **#19 "Have we hit this month's sales target yet?"** The target is stored in the company settings, so
  reading `get_company_settings` first is the right move. The expected tools had left it out, and the
  prompt also expected no widget although one of its allowed tools shows a chart. It now accepts
  `get_company_settings` too, and doesn't score the widget (`"*"`).
- **#21 "Is my latest sales report ready yet?"** `get_report_status` shows the task-status screen; the
  prompt said no screen.
- **#25 "Set our monthly sales threshold to 500,000."** This named two different settings at once
  (`sales_threshold` and `monthly_sales_target`), so the model reading the settings first was a fair
  response to an unclear ask. Reworded to "large-sale threshold", which is `sales_threshold`.

Two tool descriptions sent the model to an extra read first:

- **`update_company_settings`** said "confirm the new values with them first", so the model read the
  settings before changing them. It now says to call it directly, because the confirmation step already
  shows the user the new values.
- **`clear_draft`** (#13 failed in run 2 only: the model viewed the draft before clearing it). It now says
  there is no need to view the draft first.

A cheap model is a harder test than Claude: if deepseek-v4.1-flash picks the right tool from the
description alone, Claude should too. The manual pass in `evals/MANUAL-PASS.md` checks what the API
can't: the widgets, the forms and each client's own behaviour.

## Tool-set review (prompt 4), decided by me

From the eval results and the instructions the server had to carry, I reviewed the whole tool set and
decided each change:

| | Change | Decision | Why |
| --- | --- | --- | --- |
| A | Remove `start_sales_report` | **Removed** | It built the same report as `generate_sales_report` (step 13's way, one year only), and the server instructions needed a paragraph just to tell the two apart. `generate_sales_report` also answers with a report id in clients without Tasks, so nothing is lost. |
| B | The "what's new?" tools (`list_recent_events`, `list_orders`, `get_import_status`, `get_report_status`) | **Kept** | Each answers a different "new": events, orders, an import, a report. Eval #18 picked `list_recent_events` every run. |
| C | Three ways to record an order (`create_order`, `open_order_form`, the draft tools) | **Kept** | Three different situations: every detail given, details missing, built over several messages. Evals #9 to #13 all passed. |
| D | `find_products` and `look_up_ids` both match a product code | **Narrowed** `look_up_ids` | Its description now says it gets the ids `create_order`, `add_to_draft` and the `list_orders` filters need, and points "what is this product?" to `find_products`. |
| E | Remove `compare_designs` | **Removed** | Step 5's lesson tool (why the flat spreadsheet was a problem). It teaches normalization but does nothing for a client's sales team. |
| F | `sales_threshold` beside `monthly_sales_target` | **Renamed** to `large_order_threshold` in the tools | Eval #25 showed the model unsure which "threshold" was meant. The database column keeps its name, so no migration. |

The server now has 30 tools (29 + `load_sample_data` on demo servers). Eval prompt #28 asked about
the spreadsheet design, so it now asks to publish a waiting report instead.
