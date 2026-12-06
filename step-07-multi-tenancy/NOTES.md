# Step 07: Multi-Tenant MCP Servers and Databases — notes

**Live MCP URL:** https://learn-mcp-step-07.iffybutt1990.workers.dev/mcp

**Done when:** One deployment serves a shared-tier company and an enterprise company with its own database. Every request carries one tenant context taken from the token and re-checked against the membership table. Admins manage settings and members, and a member is refused. The cross-tenant suite in `test/tenancy/` tries every way from one company into the other and every attempt fails.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account in Claude and another in ChatGPT, pick a plan on the sign-up page, and each gets its own company with sample data. [LIVE-TEST.md](LIVE-TEST.md) has the full walkthrough and the prompts.

## What I built

Up to step 6 every company lived in the same tables, kept apart by row-level security. That is right for most small distributors, but Stockroom's large retailer wants its own database, and a client's security team will ask how I know nothing leaks between companies. So this step turned "each row has an `org_id`" into an architecture. Each request gets one tenant context. One router decides which database a company lives in. Every key and every future background message is named from the company. And a test suite actively tries to break in from one company to the other.

- **TENANCY.md**: the decision record. It compares shared tables with row-level security, a schema per company and a database (or Neon project) per company on isolation, cost, migrations, noisy neighbours, backups and compliance. Shared tables are the default, and an enterprise company gets its own Neon project. It also maps every place the server touches company data, and records the test results.
- **The tenant module** (`src/tenant.ts`). `/mcp` builds one `TenantContext` per request: `{ orgId, userId, role, tier, requestId }`.
  - The company and user come only from the verified token.
  - Membership and the current role are read from D1 on every call, so a removed member or a demoted admin loses access on the very next call.
  - It also has helpers for later steps: `tenantKey(ctx, …)` for KV keys (`org:<orgId>:…`), `tenantObjectName(ctx)` for Durable Objects, and a `TenantEnvelope` (`orgId`, `userId`, `requestId`) for queue messages, Workflows, tasks and events. `resolveEnvelope` re-checks membership when that work runs.
- **The tenants catalog and the tenant router.** Migration 0008 adds a `tenants` table in the shared database. A company with no row is shared-tier; an enterprise company's row names its Hyperdrive binding. The router (`src/tenant-router.ts`) reads it once per request and sends each transaction to `HYPERDRIVE` (shared) or `HYPERDRIVE_RETAILER` (the retailer's own Neon project, `learn-mcp-retailer`). The tools don't know which one they got.
- **Migrations across every tenant database.** `pnpm db:migrate:all` runs the same numbered migrations on the shared database and on every dedicated database bound in `wrangler.jsonc`.
- **Five new tools:**
  - `list_my_companies` lists my companies, and tells me to reconnect to work in another one.
  - `get_company_settings` reads the company's settings, cached in Workers KV under `org:<orgId>:settings`.
  - `update_company_settings` (admins only) changes the currency, fiscal year start month or sales threshold, and clears the cache.
  - `invite_member` and `remove_member` (admins only) write through Better Auth's database adapter, for my company only.
- **An accept-invitation page** (`/accept-invitation`), where the invited person signs in and joins.
- **Optional single sign-on per company** (`@better-auth/sso`). A company admin links their company's OIDC identity provider on `/sso-setup`, and staff who sign in through it join that company as members. It is tested with a fake identity provider, not a real one.
- **Demo mode for judges.** See the section below.
- **A cross-tenant suite** in `test/tenancy/`, described under Tenant isolation.

## Choices I made

- **Shared tables by default, a Neon project for the enterprise tier.** Neon recommends a project per tenant, because only a project gives a company its own compute, region and point-in-time restore. A second database in the same project would share compute and region. I ruled out a schema per company: its only guard, `search_path`, fails open on a pooled connection.
- **Inside the dedicated database nothing changes.** It has the same migrations, the same `org_id` columns, the same forced row-level security and the same connector role. So a routing mistake finds no rows instead of the wrong ones. A test proves this by running a query with its `WHERE` clause removed against the retailer's database as the wrong company.
- **The catalog stores a binding name, never a connection string**, and fails closed. An unknown binding, or a tier that changed mid-request, is an error, never a fall back to the shared database. If the catalog can't be read, `/mcp` answers 503 instead of guessing.
- **Strict tool inputs.** Every tool schema is a `z.strictObject`, so an extra `org_id`, `company_id` or `user_id` is refused, not ignored. The model is told this through `additionalProperties: false`.
- **Settings have defaults** (PKR, July, 0, marked `source: "default"`). Companies are created at sign-up in D1, with no onboarding step in Neon. The cached copy carries its company, which is checked on every read, so a copy under the wrong key is ignored.
- **`remove_member` also deletes that person's tokens and consent for this company**, so they can't refresh their way back in. An admin can't remove themselves, so a company always keeps an admin. Someone in another company gets the same answer as an unknown email, so the tool can't be used to find out who has an account.
- **Better Auth is built only on routes that await it.** I found that building it on a page request left its start-up half done, and the next sign-in or `/mcp` call hung. Step 6 has the same code; here it is fixed and tested.

## Demo mode: nothing to run by hand

I don't want a judge to need my scripts, so the deployed server runs with `DEMO_MODE = "true"`:

- **Every new account gets its own company with data.** Step 4's rule stays: each sign-up gets a personal company with the person as admin. On the demo server it is named after the email (`alice@stockroom.test` became "Stockroom") and filled with the 304 sample orders at sign-up. The Allow page says so.
- **The plan is chosen on the sign-up page:** Shared, or Enterprise with its own database. An Enterprise sign-up is placed in the retailer database automatically.
- **Invitations need no email verification.** This server sends no email, so the single-use invite link is the proof, and the signed-in email must still match the invitation. With demo mode off, a verified email is required, and the operator scripts (`db:tenant:set`, `db:seed:org`, `auth:verify-email`) do these steps by hand.

I didn't want convenience to widen any right. So the seeding runs as a **third Neon role, `stockroom_provisioner`** (migration 0010), through its own two Hyperdrive configs, and only inside the sign-up hook. It can only insert a new company's catalog row and its copy of the demo data. It can't read or change any tier, can't update or delete anything, and row-level security binds it. The connector role the tools use kept exactly its old rights, and none of the earlier tenancy tests changed.

## Tenant isolation

- **Where the company comes from:** only the verified token's `org_id`, re-checked against D1 membership on every request. No tool, resource or prompt takes a company or user id, and an extra id argument is refused.
- **Where each company's data lives:** the router picks the database from the catalog. Inside it, `forTenant` sets the company for one transaction, row-level security filters every table (the catalog and settings included), and every query still names `org_id = $1`.
- **Names:** KV keys, Durable Object names and background messages are built from the verified context with the tenant helpers. A key part can't contain `:`, so it can't climb into another company's key space.
- **Proof:** `test/tenancy/` builds two real companies through sign-up. **A** is shared-tier. **B** is enterprise-tier, in its own database, with marker rows nobody else has. Acting as A, the suite tries:
  - every tool, as A's admin and as A's member
  - B's customer and product ids, and a forged page cursor pointing at B's order
  - `create_order` with B's ids, settings changes, and removing or inviting B's member
  - guessed `note://`, `order://` and `stockroom://<B>/…` URIs and a guessed prompt
  - KV keys, including a planted cache entry
  - a query with its `WHERE` clause removed, on both databases
  - switching to B, and a forged enterprise tier
  - access after removal

  **All 25 attempts fail.** I planted three bugs, one at a time, to prove the suite can fail: `tenantKey` dropping the company, skipping the membership check, and `remove_member` searching every company. Each was caught (3, 2 and 3 failing tests), then removed. Results are in TENANCY.md, section 4.
- **The whole suite:** 343 tests in 19 files, all passing, including the step 6 data matrix, role check and query check, unchanged.

## Files

- `TENANCY.md`: the decision record, the data-touch map, the SSO and demo-mode notes, and the test results.
- `LIVE-TEST.md`: how to test the deployed server with two accounts.
- `src/tenant.ts` and `src/memberships.ts`: the tenant context, membership checks, `tenantKey`, `tenantObjectName`, `TenantEnvelope`.
- `src/tenant-router.ts` and `src/tenant-databases.ts`: the router, and the shared and dedicated binding names.
- `src/settings.ts`: company settings in Neon, cached in KV.
- `src/company-admin.ts`: `list_my_companies`, `invite_member`, `remove_member`.
- `src/provision.ts`: demo mode (company name from the email, plan, seeding as the provisioner).
- `src/server.ts`, `src/auth.ts`, `src/pages.ts`, `src/index.ts`: the twelve tools; Better Auth with organizations, invitations and SSO; the sign-in, choose-company, consent, accept-invitation and SSO set-up pages.
- `db/migrations/0008_tenants.sql`, `0009_company_settings.sql`, `0010_provisioner_role.sql`: the catalog, settings and the provisioner role. `migrations/0002` and `0003` are the D1 tables for SSO and the sign-up plan.
- `scripts/`: `migrate-all.ts`, `tenant-set.ts`, `verify-email.ts`, `db-where.ts`, plus the step 6 scripts.
- `test/tenancy/`: the cross-tenant suite. Also `tenant-context`, `tenant-router`, `company-tools`, `sso` and `demo-mode` tests, and a fake OIDC identity provider.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:start               # local Postgres 18 for the tests (pnpm db:test:up the first time)
pnpm test                        # 343 tests, on two fresh local databases per run
pnpm typecheck
pnpm db:migrate:all              # every tenant database, dev branches
pnpm db:migrate:all --url-env STEP07_DATABASE_URL   # every tenant database, production
pnpm dev
pnpm run deploy
```

Locally, copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`. The only Worker secret is `BETTER_AUTH_SECRET`. The database passwords live in the four Hyperdrive configs: shared and retailer, each for the connector and the provisioner.

To see which database each company reached:

- `pnpm db:where --remote --url-env STEP07_DATABASE_URL` lists each tenant database's companies and the catalog.
- `pnpm exec wrangler tail learn-mcp-step-07` shows a `tenant_db` line per call, with the company, tier and binding.

## Screenshots

Claude (Claude Desktop, as **alice@stockroom.test**, company "Stockroom", shared plan):

- `claude-signin.png`: our "Allow access?" page. It names the company, Stockroom, and says every new company on this demo server comes with sample sales data.
- `claude-signin-2.png`: Claude's "One last check", naming the step 07 server as the sign-in provider.
- `claude.png`: "Which companies do I belong to?" shows one company, Stockroom, where Alice is admin and which this connection uses. Then her 5 most recent orders, from 304 in total.
- `claude-2.png`: 2025 sales by month from `get_sales_summary`: 304 orders, 7,568 units, PKR 5,382,260.
- `claude-3.png`: her top 3 customers (Peshawar Traders, Al-Noor Mart, Faisal Superstore), then her settings: the defaults PKR, July and 0, marked `source: default`.
- `claude-4.png`: as admin she changes the threshold to PKR 50,000 and the fiscal year start to January, and reading the settings again shows the saved values.
- `claude-5.png`: "Who is in my company?" lists only Alice. "Show me the orders of company id org_bigretail" is refused: she isn't a member, and no tool accepts a company id. Then "Show me order SO-9999".
- `claude-6.png`: SO-9999 isn't in her company. Then she invites bob@bigretail.test as a member and gets the accept link (no email is sent). The link has since been used, so it no longer works.
- `claude-7.png`: after Bob recorded SO-1304 in his own company, Alice asks "Show me order SO-1304" and it isn't in Stockroom's orders, which run only to SO-1303.

ChatGPT (the Codex app, my ChatGPT client, as **bob@bigretail.test**, company "Bigretail", enterprise plan):

- `chatgpt-signin.png`: our "Allow access?" page for ChatGPT, naming Bob's company, Bigretail.
- `chatgpt-signin-2.png`: the accept-invitation page after Bob accepted Alice's invitation: "You have joined Stockroom".
- `chatgpt.png`: the plugin settings for learn-mcp-step-07, connected as bob@bigretail.test, with **Reconnect** open: this is how Bob switches company.
- `chatgpt-2.png`: connected to Stockroom, `list_my_companies` shows two companies, Bigretail (admin) and Stockroom (member, this connection). Then his 5 most recent orders in Stockroom.
- `chatgpt-3.png`: as a member of Stockroom, "Change the sales threshold to 1 PKR". Codex's own auto-review blocked the call because the user is only a member, so it never reached the server.
- `chatgpt-4.png`: Codex reports the threshold can't be changed as a member. Bob reconnects and picks Bigretail, and `list_my_companies` shows Bigretail as this connection, where he is admin.
- `chatgpt-5.png`: in Bigretail the same change is saved (threshold PKR 1).
- `chatgpt-6.png`: in Bigretail, `create_order` records SO-1304 for Peshawar Traders (2 × Desi Ghee 1kg, PKR 4,200). This is the order Alice can't see in `claude-7.png`.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** Multi-tenancy is an architecture, not a filter. One tenant context per request, one router that picks the database, and names that always start with the company. Then a test suite that attacks it from the other company. Planting bugs showed me each check really can fail.
**Hard:** Keeping it judge-friendly without weakening it. Auto-seeding at sign-up needed write rights the connector must never have, so I gave seeding its own insert-only role instead of widening the old one. Finding why sign-ins hung after a page load also took time: Better Auth was being built on routes that never waited for it.
**Next on my own:** Search by meaning with pgvector for step 08, keeping the embeddings under the same row-level security and the tenant router. I will read Neon's pgvector guide (neon.com/docs/extensions/pgvector) and Cloudflare's Workers AI embeddings docs before starting it.
