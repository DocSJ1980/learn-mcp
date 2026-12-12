# Step 17: Testing and observability — notes

**Live MCP URL:** https://learn-mcp-step-17.reddotsesports.workers.dev/mcp

**Done when:** I can prove the server works, see what it does in production, and stop a change
that breaks its shape. Two real users sign in over OAuth in the tests and never see each other's
data, 30 realistic prompts check that a model picks the right tool from my descriptions, every tool
call writes one log line and a trace, and a script in CI fails any change that crosses a boundary
in [ARCHITECTURE.md](ARCHITECTURE.md).

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an
account and say yes when you're offered sample data. [LIVE-TEST.md](LIVE-TEST.md) has the manual
pass and where to watch the logs and a trace.

## What I built

This step adds no features: it adds the checks around the server I already had. As in the last
steps, the README's seven prompts did the heavy lifting. I took them one at a time with Claude,
decided the things that were mine to decide (the architecture rules and every tool-set change),
and did the manual pass in both apps myself.

- **A test plan ([TESTING.md](TESTING.md)).** It lists everything the server has (tools, widgets,
  the Durable Object, queues, the Workflow, Tasks, Events, auth) and what unit tests, integration
  tests and evals each catch that the others can't. The gap it found: no test signed in for real.
- **Two real users over MCP (`test/integration/two-users-over-mcp.test.ts`, 9 tests).** Alice
  (shared tables) and Bilal (his own database) each sign in through the full OAuth flow and call the
  server with a real token. A missing or fake token gets 401, both see the same tool list, an
  `org_id` argument is refused, 12 read tools never show Alice any of Bilal's rows, and Alice's
  writes (settings, an order, a draft) stay hers.
- **Evals ([evals/](evals/)).** 30 prompts from a sales manager and staff, each with the tool,
  arguments and screen I expect. `pnpm evals` reads the tool list from the deployed server, asks a
  model which tool it would call for each prompt (nothing runs), then runs the 8 read-only prompts
  for real against the server. Results go to [evals/RESULTS.md](evals/RESULTS.md), and every run is
  kept in `evals/results/`.
- **Logs and traces ([OBSERVABILITY.md](OBSERVABILITY.md)).** Every tool call writes one JSON line
  (tool, company, user, request, trace, duration, outcome, error type) and never its arguments, an
  email or a name. Workers Logs and traces are on, with my own spans around each tool, database
  transaction, queue send and consume, and Workflow start. Queue messages carry the trace id, so a
  background job can be tied back to the call that started it.
- **The architecture check ([ARCHITECTURE.md](ARCHITECTURE.md), `scripts/check-architecture.sh`).**
  Seven rules, for example: only `src/db.ts` opens a transaction or sets the company, only three
  files import the `pg` driver, only the tenant helpers build KV keys and Durable Object names, and
  no tool input has a company or user id. The script fails naming the rule, file and line, and
  fails (not passes) if a folder is missing or a search breaks.
- **CI (`.github/workflows/step-17.yml`).** On every push that touches the step: the architecture
  check, the typecheck, every test, and the cross-tenant and integration suites again on their own.

## The deliberate crossing

I added `import { Client } from "pg";` to `src/look-up-ids.ts` (a tool), without committing it, and
ran the check:

```text
FAIL rule 2 (only src/db.ts imports the database driver pg): src/look-up-ids.ts:1: import { Client } from "pg"; // deliberate crossing for the step 17 demo
Architecture check failed: see ARCHITECTURE.md for the rules.
exit code: 1
```

Then I removed the line, and the check passed again: `Architecture check passed: 7 rules, no
crossings in src/ and widgets/.`

## Choices I made

### Evals with deepseek, not the Claude API

The README's eval script calls the Claude API and its MCP connector, which needs paid API credits. I
don't have those, so, following [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md),
the script calls `deepseek-v4.1-flash` on Ollama Cloud (with my own Ollama key) with the same tool
definitions. For the live part, the script itself plays the MCP client: it runs each read-only tool
the model picks against the server and gives the result back. A small open model is a harder test of
my descriptions than Claude: if it picks the right tool, Claude should too. The manual pass in both
apps covers the rest.

### What the evals changed

The first run scored 27 of 30. Three misses were my own eval prompts being wrong (one asked for
"the monthly sales threshold", which is two different settings), and two descriptions led the model
to read before acting. I fixed both, and the next full run scored 30 of 30, with 8 of 8 live. Over
six runs one prompt ("I need to put in a new order.") once got a question back instead of the form,
so I keep it on the list to watch rather than change it. The runs are in TESTING.md.

### The tool-set review

I looked at the whole tool set, not one tool at a time, and decided each change:

- **Removed `start_sales_report`.** It built the same report as `generate_sales_report`, and the
  server instructions needed a paragraph just to tell them apart.
- **Removed `compare_designs`.** It was step 5's lesson on why the spreadsheet was a problem. It
  taught me normalization, but it does nothing for a client's sales team.
- **Renamed `sales_threshold` to `large_order_threshold`** in the tools, so it can't be mixed up
  with `monthly_sales_target`. The database column keeps its name, so no migration.
- **Narrowed `look_up_ids`** to "get the ids an order needs", pointing product questions to
  `find_products`.
- **Kept** the four "what's new?" tools and the three ways to record an order: each answers a
  different situation, and the evals picked the right one every time.

The server went from 32 tools to 30.

### What the logs showed

The live logs taught me two things, both fixed:

- **A false error on every request.** Each call logged `pg_client_error` at error level: the
  Postgres client reporting its socket closing after the work was done. An error on every call hides
  the real ones, so `src/db.ts` stops listening once the transaction is finished. After the
  redeploy, a run of 9 calls logged none.
- **An error type that said nothing.** A `NO_DATA` answer logged only `error_type: "error"`. A tool
  error that starts with a code now logs that code.

### Architecture rules

Claude proposed seven rules from what the code does today, and I approved them. The one real
choice: the demo-data copy at sign-up (`src/demo-seed.ts`) and the migration runner
(`src/migrations.ts`) also open their own transactions, so rule 1 allows those two files beside
`src/db.ts`. They run as the owner or provisioner, never for a tool call. The check can't catch
everything (a driver loaded by a string built at run time, or SQL that sets the company another
way), and its top comment says so.

### New accounts

My third Cloudflare account was full (10 of 10 Hyperdrive configs, from steps 12 to 16), so step 17
runs on a fourth free Cloudflare account and a new Neon account, with a `cf` login profile bound to
this folder only. Steps 12 to 16 stay live on the third account.

## Tenant isolation

- **The cross-tenant suite from step 7 runs in CI on every push**, in its own job step as well as in
  the full run.
- **New in this step, over real OAuth:** two users in two companies (one on shared tables, one in
  its own database) call the server with real tokens. 12 read tools never show one the other's
  rows, an `org_id` argument is refused, and each one's writes stay in their own company.
- **Logs name the company by id only**, and a test checks no log line holds an email, a company
  name, a connection string or a bearer token.
- **The architecture check guards the tenant boundary:** only `src/db.ts` sets the company for a
  transaction, and only the tenant helpers build KV keys and Durable Object names.

## Client support

Manual pass, 30 prompts each, in a new chat per prompt ([evals/MANUAL-PASS.md](evals/MANUAL-PASS.md)):

| Client | First pass | Final |
| --- | --- | --- |
| Claude Desktop (Haiku 5.5) | 28 of 30 | 30 of 30 |
| ChatGPT (free plan) | 30 of 30 | 30 of 30 |

- **Claude Desktop:** #5 drew the customer chart instead of answering "who is our best customer?" in
  words, so I changed `get_sales_summary`'s description to send a single figure or name to
  `answer_business_question`; the retest passed. #24 called no tool the first time and answered from
  Claude's own memory of an unrelated file; a new chat called `get_company_settings`.
- **ChatGPT:** every prompt called the expected tool. I checked which tool ran from the server's own
  `tool_call` log lines, not from the reply. Widgets (orders table, sales chart, order form, report
  status) all showed.
- **Confirmations:** Claude shows the elicitation form (type CLEAR, SAVE, PUBLISH or IMPORT). ChatGPT
  has no elicitation, so the two-call fallback asks in the chat, and ChatGPT adds its own "Allow"
  prompt before every write. Its safety check called our confirmation wording "classifier steering",
  but still let it through.
- **Raw ids:** prompts #10 and #11 use ids from the eval script's company. In my own company
  `create_order` refused them ("No customer #3 in your company"), which is tenant isolation working,
  so I reran them with my own company's ids.

## Files

- **New:**
  - `src/observability.ts`: the tool-call log line, error types and custom spans.
  - `scripts/evals.ts`, `scripts/eval-auth.ts`, `evals/prompts.json`, `evals/MANUAL-PASS.md`,
    `evals/RESULTS.md`, `evals/results/`.
  - `scripts/check-architecture.sh` and `ARCHITECTURE.md`.
  - `test/integration/two-users-over-mcp.test.ts` and `test/observability.test.ts`.
  - `TESTING.md` and `OBSERVABILITY.md`.
- **Changed:**
  - `src/server.ts`: a span and a log line around every tool, the two removed tools, and the
    reworded descriptions.
  - `src/db.ts`, `src/tenant-router.ts`, `src/imports.ts`, `src/events.ts`, `src/index.ts`: spans,
    and the false error removed.
  - `src/tenant.ts`: the trace id in the background-work envelope.
  - `src/settings.ts`: `large_order_threshold`.
  - `cloudflare.config.ts`: Workers Logs and traces on.
- **Removed:** `src/compare-designs.ts` and its tests.
- **CI:** `.github/workflows/step-17.yml`, at the repo root.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm check:architecture
pnpm typecheck
pnpm test                    # 640 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP17_DATABASE_URL for production
pnpm run deploy              # cf deploy
pnpm evals                   # OLLAMA_CLOUD_API_KEY in .env, EVAL_EMAIL and EVAL_PASSWORD in .dev.vars
```

Secrets are set once, in your own terminal: `pnpm exec cf workers secrets update BETTER_AUTH_SECRET`
and `pnpm exec cf workers secrets update CONFIRM_SECRET`.

## Screenshots

- `claude.png`: connecting Claude Desktop, the manual pass prompts, the eval results card, and
  passing CI.
- `chatgpt.png`: signing in from ChatGPT, the manual pass prompts, and the trace of one
  `create_order` call from ChatGPT (trace `5663fabc763de5f9e56990bce7d56010`: auth lookup in D1, the
  call limit in the user's Durable Object, two transactions on the enterprise company's own database
  through `HYPERDRIVE_RETAILER`, the event sent to the queue, then the `tool_call` log line at
  1,471 ms).

## Reflection

- **What I learned:** passing tests don't prove the model picks the right tool; the evals and the manual pass catch that, and a log line with the company, request and trace id let me prove which tool ChatGPT really called.
- **What was hard and how I got past it:** I had no Anthropic key, so the evals run on deepseek through Ollama Cloud, and the four-hour manual pass in Claude was slow, so Claude ran the ChatGPT half in my browser while I checked it; the prompts did most of the coding, my part was the decisions and the checking.
- **What I will learn next on my own:** how ChatGPT's safety check judges tool descriptions, since it flagged our confirmation wording, and how to run the evals in CI on every deploy cheaply.
