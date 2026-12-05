# Step 06: Production Data Tools on Neon — notes

**Live MCP URL:** https://learn-mcp-step-06.iffybutt1990.workers.dev/mcp

**Done when:** The server reaches Neon only through Hyperdrive as a role that can't skip row-level security. Claude and ChatGPT can page through orders, summarize sales and record an order. The data matrix and the query check pass, and each catches the bugs planted for it.

## What I built

Step 5 gave me a well-designed database. This step made it safe to hand to a real client. The questions changed from "does the query work?" to things like: what happens when a hundred people call at once, when the list has thousands of orders, when a write fails halfway, or when one of my queries forgets which company it is for? Each prompt answered one of those questions, and the planted-bug exercise at the end made the answers concrete. I watched a real bug pass every test except the one check built for it.

- **Hyperdrive in front of Neon.** The Worker no longer holds any database connection string. It reaches the `step-06` branch only through the `HYPERDRIVE` binding (config `learn-mcp-step-06`, caching disabled), which keeps warm connections to Neon and lends one to each request.
- **Two roles.** The owner (`neondb_owner`) runs migrations. The connector (`stockroom_app`, made in migration 0006) is what Hyperdrive connects as. It can read and write business rows, but it can't change the schema, can't TRUNCATE and has no BYPASSRLS.
- **Two branches.** `step-06` is production, which is what Hyperdrive points at. `step-06-dev` was made from it for local work. `pnpm dev` connects there directly, as `stockroom_app`.
- **Three new tools:**
  - `list_orders`: newest first, filtered by date range, `customer_id` or `product_id`, 1 to 50 per page, with a cursor for the next page and the total number of matching orders.
  - `get_sales_summary`: totals by month, product or customer over any date range. The top rows are shown, the rest are added up in "others", and the grand total is always included.
  - `create_order`: records one order and its lines in a single transaction. The server assigns the next `SO-` number and copies today's catalog price into `unit_price`.
- **Row-level security** on all 10 business tables (migration 0007), forced, with one policy for every role. Every tool reaches the database through `forTenant`, which sets the company for its transaction only.
- The step 5 tools (`describe_schema`, `answer_business_question`, `compare_designs`) and `list_company_members` are unchanged for the user. They now run through `forTenant` too.

## Choices I made

- **The connector role is made in SQL, not in the Neon console.** A console or API role joins `neon_superuser` and gets BYPASSRLS. On Neon even the owner has BYPASSRLS, so FORCE alone would not protect us: the protection comes from the Worker never connecting as the owner. A test fails if `stockroom_app` ever gets BYPASSRLS. The migration also stops if the role already exists with too many rights.
- **The role's password is not in git.** I set a temporary password in SQL, then had Neon reset it (`neon roles reset-password`), so the real one never appears in SQL history. It lives only in the Hyperdrive config and my git-ignored `.env`.
- **The connection strings moved from `.dev.vars` to `.env`.** `.dev.vars` becomes the Worker's environment in `pnpm dev`, and the Worker should hold no connection string. `.env` holds the local Hyperdrive string (connector on `step-06-dev`) and the two owner strings for the scripts.
- **Hyperdrive caching is off.** A cache recognises a query by its SQL text and parameters only, not by the `set_config` that named the company, so two companies sending the same query could be handed each other's rows (book lesson 19.9). The company is also a parameter in every query, so each lock covers the other.
- **Cursor paging, not page numbers.** The cursor continues after `(order_date, order_id)`, so a new order arriving between calls doesn't shift the pages. It also records the filters it was made with, so a cursor reused with different filters is refused with a clear message.
- **Filters take ids, not names.** That keeps step 5's rule that no tool input is free text. The ids come from `get_sales_summary` rows.
- **The server owns the order id and the price.** The model sends only the customer, the date and the products with their quantities. An extra field such as a made-up `unit_price` is refused. A lock per company stops two orders created at the same moment from getting the same number.
- **`create_order` is marked not read-only, not destructive and not idempotent.** It only adds rows, so it isn't destructive. A second call records a second order, so it isn't idempotent. Confirmation before writing comes in step 16.
- **The seed script works under the policies.** It reads the demo company with that company set, then switches the company and writes the copy.

## What pooling changes

Without Hyperdrive, every tool call opened a fresh TCP and TLS connection to Neon and logged in, which costs a few round trips before the first query. A busy hour of many short calls could also exhaust Neon's connection limit. With Hyperdrive, the Worker's `connect()` goes to Hyperdrive, close to the Worker, which lends one of the connections it keeps open to Neon. Its pool works in transaction mode: the connection is ours from BEGIN to COMMIT, then it is reset and lent to the next request, which may be another company's. That is why the company may only ever be set inside a transaction (`set_config(..., true)`), never on the connection.

## Row-level security: which check catches which bug

Three checks guard the company boundary. Each catches a different mistake, so all three run in `pnpm test` on every change:

- **The data matrix** (`test/data-matrix.test.ts`, book lesson 19.12) acts as company A against every business table, every write, one shared connection and every tool, and must find nothing of company B's. It also checks that A's answers are complete, not just safe.
- **The role check** (`test/role-check.test.ts` and `test/connector-role.test.ts`) reads the catalog. It checks that every business table has row-level security enabled and forced, with the exact policy on reads and writes. It also checks that the connector has no BYPASSRLS, that nobody can TRUNCATE a business table, and that the connector can't reach a SECURITY DEFINER function, an unsafe view or a materialized view.
- **The query check** (`test/query-check.test.ts`) runs each tool's own query functions twice for company A: once as the Worker does, and once as a role that bypasses row-level security. The answers must be identical, so a query must name its company itself, not lean on the policy.

I planted each bug on its own, ran the whole suite (194 tests), recorded what failed, and removed it. No planted code is left in the step.

| Planted bug | What it breaks | Caught by | Result |
| --- | --- | --- | --- |
| 1. The `orders` policy's `WITH CHECK` set to `true` | Company A could write a row for company B | Data matrix ("orders: A can't insert a row for B") and role check (the policy expression) | 2 tests failed |
| 2. `list_orders` runs its query with `withDb` instead of `forTenant`, so no company is set | One query outside the tenant transaction | Data matrix ("A's answers are A's own data, not empty" and "paging through all of A's orders"), plus 8 `list_orders` tool tests | 10 tests failed |
| 3. `list_orders` loses `o.org_id = $1` from its `WHERE` clause | The query's own company filter, the second lock | **Only the query check** | 1 test failed |

What each result teaches:

- **Bug 1.** A policy with no `WITH CHECK` at all would not leak: PostgreSQL then checks new rows with `USING`. `WITH CHECK (true)` is the dangerous one, because it lets any row in. The matrix catches it by trying the write. The role check catches it by reading the policy text.
- **Bug 2 fails closed.** With no company set, `current_setting('app.tenant_id', true)` is null, the policy matches no row, and the tool returns an empty list. Nothing leaks, but the answers are wrong. The matrix catches it because it checks that A's answers match A's real row counts, not only that B's rows are absent.
- **Bug 3 is invisible to the matrix.** Row-level security still hides B's rows, so every answer stays correct. But the query has lost its second lock: if Hyperdrive caching were switched on, or a policy dropped, it would leak (book lesson 19.9). Only the query check sees it, because its second run has row-level security out of the way. B's orders then appear in A's list, and the two runs differ.

Other gaps from book lesson 19.10, and where each is closed:

- **The same "not found".** Another company's customer or product id gets exactly the same reply as an id nobody has, in `list_orders` and `create_order` (data matrix, matrix 4).
- **No TRUNCATE.** Neither role may run it on a business table: migration 0007 revokes it from the owner too, and the role check reads the grants. TRUNCATE ignores row-level security.
- **No way around the policies.** There are no SECURITY DEFINER functions the connector can run, and no view it can read unless the view is `security_invoker`. There are no materialized views, and functions the owner creates later aren't executable by everyone by default.
- **No rows in logs or errors.** A failed database call logs only the event, the company, the error kind and its SQLSTATE code. It never logs the message (which can quote a value), the SQL or the connection string. The model only ever sees fixed, plain-language errors.
- **Scripts set the company too.** The seed script (`src/demo-seed.ts`) reads as the demo company, then writes as the new one. A test runs it as a role the policies bind.

## Tenant isolation

- **Where the company comes from:** only the verified token's `org_id`, re-checked against the membership in D1 on every request. No tool takes a company or user id.
- **Three locks:**
  1. `forTenant` sets the company for one transaction.
  2. Row-level security on every business table shows and accepts only that company's rows.
  3. Every query still names `org_id = $1`.
- **In every key:** every primary and foreign key starts with `org_id` (from step 5), so even a write the policy allowed couldn't point at another company's row.
- **Proof:** the data matrix, the role check and the query check above, plus the per-tool tests in `test/orders-and-summary.test.ts` and `test/create-order.test.ts`.

## Files

- `src/db.ts`: `withDb` and `forTenant`, the only way a tool reaches Neon.
- `src/orders.ts`: `list_orders` (filters, cursor paging).
- `src/sales-summary.ts`: `get_sales_summary`.
- `src/create-order.ts`: `create_order` (validation, one transaction, price copy).
- `src/server.ts`: the MCP server, its seven tools and the safe error logging.
- `src/business-questions.ts`: the step 5 questions, now also sharing the revenue and join fragments with the new tools.
- `src/demo-seed.ts` and `scripts/seed-org.ts`: copy the demo company's data, working under row-level security.
- `scripts/db-sessions.ts`: who is connected to a branch, the Hyperdrive evidence.
- `db/migrations/0006_connector_role.sql` and `0007_row_level_security.sql`: the connector role, and row-level security.
- `test/`: 194 tests in the Workers runtime, as the connector role, on a fresh local Postgres per run. `role-check`, `data-matrix` and `query-check` are the three isolation checks.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up                  # once: local Postgres 18 for the tests (pnpm db:test:start after a reboot)
pnpm test                        # 194 tests
pnpm typecheck
pnpm db:migrate                  # migrations on step-06-dev (owner string in .env)
pnpm db:migrate --url-env STEP06_DATABASE_URL   # migrations on step-06, the production branch
pnpm dev                         # local server; Hyperdrive's local string in .env points at step-06-dev
pnpm run deploy
```

Locally, copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`. In production, the only Worker secret is `BETTER_AUTH_SECRET`; the database password lives in the Hyperdrive config.

To see the sample data, sign in to the deployed server once, then:

```bash
pnpm db:seed:org --email <your sign-in email> --remote --url-env STEP06_DATABASE_URL
```

To confirm requests go through Hyperdrive:

- `pnpm db:sessions --url-env STEP06_DATABASE_URL` right after a tool call shows `stockroom_app` sessions from Cloudflare addresses, never `neondb_owner`.
- In the Cloudflare dashboard, **Storage & databases → Hyperdrive → learn-mcp-step-06 → Metrics**, the query count rises as the tools are used.
- `pnpm exec wrangler hyperdrive get 6478d0ec0f834ebaa17841dce4bd3958` shows caching disabled and the user `stockroom_app`.
- `pnpm exec wrangler secret list` lists only `BETTER_AUTH_SECRET`, so Hyperdrive is the Worker's only way to the database.

## Screenshots

Claude (Claude Desktop, signed in as my step 06 account, Alice's company):

- `claude-signin-1.png`: our "Allow access?" page when connecting Claude to the step 06 server. It was taken before I updated the wording to say the server can also record orders.
- `claude-signin-2.png`: Claude's "One last check" before connecting, naming the step 06 server as the sign-in provider.
- `claude.png`: orders and items this year. The first call failed with a network error while Neon woke up, and Claude retried. 2026 has no sales yet, so it gave the 2025 totals (304 orders, 7,568 units, PKR 5,382,260). Then the first page of `list_orders`, my 10 most recent orders.
- `claude-2.png`: the rest of page 1, then "Show me the next page": `list_orders` with the cursor, orders 11 to 20.
- `claude-3.png`: page 2 continued, with 304 orders in total, then "sales by month for 2025" from `get_sales_summary`.
- `claude-4.png`: the twelve months adding up to 304 orders and PKR 5,382,260, then the top 5 customers since July 2025, led by Peshawar Traders.
- `claude-5.png`: the top 5's share of revenue, and Peshawar Traders' 14 orders since July from `list_orders` filtered by `customer_id`.
- `claude-6.png`: `create_order` recording SO-1304 for Peshawar Traders: 3 × Desi Ghee 1kg at PKR 2,100 and 1 × Black Tea 950g at PKR 1,150, total PKR 7,450, at catalog prices. Then "Show my latest order" returns SO-1304 first, and the company has 305 orders.
- `claude-7.png`: "charge 1 rupee each" is refused. `create_order` has no price field and the server always copies the catalog price.

ChatGPT (the Codex app, my ChatGPT client, with the tool calls expanded):

- `chatgpt-signin.png`: our "Allow access?" page when connecting ChatGPT to the step 06 server.
- `chatgpt.png`: "Show me my 10 most recent orders" calling `list_orders`, with the tool's text (10 of 305 matching orders, SO-1304 first) and JSON output.
- `chatgpt-2.png`: the 10 orders as a table, then "Show me the next page" calling `list_orders` with the cursor.
- `chatgpt-3.png`: page 2 (SO-1303 to SO-1283) and its JSON, noting 305 matching orders and another next-page cursor.
- `chatgpt-4.png`: 2025 sales by month from `get_sales_summary`, totalling 304 orders, 7,568 units and PKR 5,382,260.
- `chatgpt-5.png`: the top 5 customers since July 2025, then Peshawar Traders' orders for the same period. It includes SO-1304, the order Claude had just recorded.
- `chatgpt-6.png`: `create_order` recording SO-1305 (the same products, PKR 7,450), "Show my latest order" returning SO-1305, and the 1-rupee order refused.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** Security in layers. Row-level security keeps companies apart even if my code forgets the filter, but it only works if the server's role can't bypass it. On Neon even the owner can, so a separate connector role is what really protects the data. And one bug, a missing `org_id` filter, passes every test except a check built to look at the queries themselves.
**Hard:** Keeping track of which role and which branch each connection uses: owner or connector, `step-06` or `step-06-dev`, Hyperdrive or direct. Writing them down, two roles and three files with one purpose each, and planting the bugs to watch which test failed is what made it click.
**Next on my own:** Multi-tenancy, which step 07 builds on this: a dedicated database per enterprise company and a tenant router. I will read Neon's multi-tenancy guides on neon.com/docs and book lesson 19.8 again before starting it.
