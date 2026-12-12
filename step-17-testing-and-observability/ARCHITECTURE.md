# Architecture: the boundaries every change stays inside

From step 17 on, coding agents write most of this server's changes, and nobody reads every line.
So instead of reading every line, I govern the shape of the server: a few boundaries, written
here, and `scripts/check-architecture.sh`, which fails CI when a change crosses one (book lesson
15.10).

**These rules are mine.** An agent may propose changing a rule, but never in the same commit as
the code that rule governs. A rule change gets its own commit and its own review.

## The shape of the server

```
                         Claude / ChatGPT
                                │  POST /mcp + Bearer token
                                ▼
src/index.ts ── /api/auth/*, pages ──► src/auth.ts (Better Auth, D1)
  │  /mcp: verifies the token (requireMcpAuth), then
  │  resolveTenant (src/tenant.ts): re-checks membership and role in D1,
  │  creates the tenant router (src/tenant-router.ts)
  ▼
src/mcp.ts ── serveMcp: the stateless createMcpHandler (module level) passes the tenant
  │            and router in authInfo; buildServer runs once per request
  ▼
src/server.ts ── buildServer: registers every tool; each call passes ONE wrapper:
  │                scope check → call limit → tool → audit row → log line + span
  ├─► tool modules (orders.ts, create-order.ts, settings.ts, policy-search.ts, …)
  │       │  router.forTenant(ctx, db => …)
  │       ▼
  │   src/tenant-router.ts ── picks HYPERDRIVE (shared) or HYPERDRIVE_RETAILER (enterprise)
  │       ▼
  │   src/db.ts ── the only door to Postgres: BEGIN, set_config(app.tenant_id), work, COMMIT
  │                (Neon through Hyperdrive, connector role stockroom_app, row-level security)
  ├─► src/settings.ts ── Workers KV (SETTINGS_CACHE), keys from tenantKey()
  ├─► src/user-state.ts ── Durable Object UserState, named by tenantObjectName()
  ├─► src/imports.ts, src/events.ts ── Queues (envelope: orgId, userId, requestId, traceId)
  └─► SALES_REPORTS ── Workflow (src/report-workflow.ts), same envelope

Background, outside any request (each re-checks the envelope's user before acting):
  index.ts queue()     ──► src/import-consumer.ts, src/event-delivery.ts ──► router ──► db.ts
  index.ts scheduled() ──► sweepOutbox (src/event-delivery.ts)
  report-workflow.ts   ──► router ──► db.ts

widgets/ ── React screens bundled into ui:// resources (src/widgets.ts); import only src/sales-schemas.ts
scripts/, test/ ── Node and Vitest; may use the driver directly (migrations, seeding, checks)
```

## The rules

| # | Rule | Allowed in | Why |
| --- | --- | --- | --- |
| 1 | Only the tenant module opens a database transaction or sets the company (`BEGIN`, `COMMIT`, `ROLLBACK`, `set_config`). A `SAVEPOINT` inside a transaction it opened is fine | `src/db.ts`; also `src/demo-seed.ts` (sign-up provisioning, as the INSERT-only provisioner role) and `src/migrations.ts` (Node scripts only, as the owner) | Row-level security holds only if every query runs after `set_config('app.tenant_id', …, true)` in the same transaction. One door means one place to get it right |
| 2 | Tools, resources and widgets never import the database driver `pg` | the same three files | A tool with its own client can skip the company setting and the connector role |
| 3 | Only the tenant router gets a raw connection (`forTenant`, `createClient` from `src/db.ts`); everything else goes through `router.forTenant` | `src/tenant-router.ts`, `src/provision.ts` | The router is what sends an enterprise company to its own database |
| 4 | KV keys and Durable Object names are built only by the tenant helpers (`tenantKey`, `tenantObjectName`), and only `src/settings.ts` touches Workers KV | `src/tenant.ts`; `src/user-state.ts` for `idFromName(tenantObjectName(…))`; `src/settings.ts` for KV | Every key starts with the company from the verified token, never from tool input |
| 5 | Secrets are read from `env` in one place each | `src/auth.ts` (`BETTER_AUTH_SECRET`, `BETTER_AUTH_SECRETS`), `src/mcp.ts` (`CONFIRM_SECRET`), `src/embeddings.ts` (`WORKERS_AI_API_TOKEN`, Node scripts) | A secret passed around is a secret that ends up in a log |
| 6 | No tool input schema has a company or user id field (`org_id`, `orgId`, `user_id`, `userId`, `company_id`) | `src/tenant.ts` (the context and envelope schemas, never tool input) | The company comes only from the token (AGENTS.md, Multi-tenancy) |
| 7 | Folders import only what they may: `widgets/` imports only `src/sales-schemas.ts` from the server; `src/` never imports `test/`, `scripts/` or `widgets/` | | Widgets run in the client's iframe and must not pull server code into the bundle; server code must not depend on test helpers |

Logging is governed by a test rather than a search: no log line may carry a tool's arguments, an
email or a name (`test/observability.test.ts`, OBSERVABILITY.md).

## The check

```bash
pnpm check:architecture      # bash scripts/check-architecture.sh
```

It prints `FAIL <rule>: <file>:<line>: <code>` for each crossing and exits 1; it exits 2 if a folder
is missing or a search fails, so a broken check can never pass. Its top comment lists what a search
cannot catch, and which tests cover those instead.

## Exceptions I accepted

- **`src/demo-seed.ts`** opens its own transaction as `stockroom_provisioner` to copy sample data at
  sign-up (step 7's demo mode). It can only INSERT, and it sets the new company first, like `db.ts`.
- **`src/migrations.ts`** runs only from `scripts/` in Node, as the database owner, to apply
  migrations. The Worker never imports it.
