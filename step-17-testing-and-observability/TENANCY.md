# TENANCY.md: how Stockroom keeps its companies apart

This is the decision record for step 07. It compares the three ways of keeping
companies' data apart, records the model this server uses, and maps every place the
server touches company data to the tenant context it gets.

**Decision (short version).** Every company starts on the **shared tier**: shared
tables in one Neon database, `org_id` on every row and in every key, and row-level
security forced on every business table. A company that pays for it, or whose
contract requires it, moves to the **enterprise tier**: its own Neon database
behind its own Hyperdrive config, with the same migrations, the same row-level
security and the same code. Nobody gets a schema of their own.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book
lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/),
[18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/),
[18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/),
[18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/),
[19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/),
[19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/),
[19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/),
[19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/),
and field guide checklists F7 (data) and F9 (sign-in).

## 1. The three models

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database or Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| **What it is** | One set of tables. Every row carries `org_id`; a forced RLS policy shows a transaction only the rows of the company set for it. | One database; each company gets its own schema (`org_abc.orders`, …) with identical tables. | Each company gets its own Postgres database (same Neon project) or its own Neon project (own compute, own region). |
| **Isolation** | Logical. Enforced by the database on every query: a query that forgets its `WHERE org_id` still sees only its own company. Depends on every table having RLS forced and the connector role having no `BYPASSRLS`. | Logical, by name. No filter at all: isolation depends on every connection setting the right `search_path` every time. A wrong or stale `search_path` on a pooled connection reads another company's tables in full, with nothing to stop it. Weaker than RLS in practice. | Physical. A query can only reach the database its connection points to. The weak point moves to the router: the wrong connection string means the wrong company. A project also gets its own compute and keys. |
| **Cost** | Lowest. One database, one compute, one Hyperdrive config, one pool. Adding a company is one row. | Low in money, high in operations: one database, but catalog size grows with every company (thousands of schemas strain `pg_catalog`). Neon says it doesn't lower cost or ops against many databases. | Highest per company. Each database needs a Hyperdrive config (connections are pooled per config). A Neon project per company also has its own compute bill, though inactive projects scale to zero and cost almost nothing. Plan limits cap the count. |
| **Migrations** | Run once. | Run once per schema, and a half-finished run leaves companies on different versions. | Run once per database. Needs a runner that loops over every tenant database and records each one's version (step 07 adds this). |
| **Noisy neighbours** | One company's heavy query slows everyone on the same compute. Handled with per-company limits (later steps) and, if needed, moving that company out. | Same as shared: one compute. | A separate project has its own compute, so a spike stays with its owner. A separate database inside the same project still shares compute. |
| **Backups and restore** | Neon's point-in-time restore works on the whole branch. Restoring one company means restoring to a new branch and copying that company's rows back by `org_id`. Export and delete are by `org_id`. | A whole schema can be dumped, restored or dropped on its own. Neon's instant restore still works per branch, not per schema. | Restore, export or delete the whole database or project. Per-company point-in-time restore is natural with a project per company. |
| **Compliance** | All companies in one region, one database. Fine for most small distributors. A company that demands "our data in our own database" or "in this country" can't be served. | No better than shared for residency: same database, same region. | A Neon project is deployed in one region, so a company that needs its data in a given country gets a project there. Easiest to explain to an auditor: "your data is in this database and nowhere else". |
| **Code** | One code path. | Every query must be schema-qualified or rely on `search_path`. | One code path if a router picks the connection and tools never see it. |

## 2. Decision

1. **Shared schema with RLS is the default** for every company (the "shared" tier).
   It is what steps 5 and 6 built: `org_id` in every primary and foreign key,
   `ENABLE` + `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` on
   `current_setting('app.tenant_id', true)`, the company set per transaction with
   `set_config(..., $1, true)` in one helper (`forTenant`), the connector role
   `stockroom_app` without `BYPASSRLS`, and Hyperdrive caching off. Both the book
   (19.7, "start every company in shared tables") and Neon ("a reasonable starting
   point") agree.
2. **An enterprise company gets its own Neon database** (the "enterprise" tier),
   reached through its own Hyperdrive config, only for a reason that can be written
   down: a contract that requires its own database or region, its own backup and
   restore schedule, or load large enough to slow the shared companies. Stockroom's
   large retailer is the first. Inside that database nothing changes: the same
   numbered migrations, the same `org_id` columns, the same forced RLS and the same
   connector role, so a routing mistake still finds no rows rather than the wrong
   ones (each lock covers the other).
3. **No schema per tenant.** It has the operational cost of many databases without
   their isolation, and its only guard (`search_path`) fails open on a pooled
   connection. Neon doesn't recommend it for SaaS either.
4. **One deployment for all tiers.** Tools never know the tier. The tenant module
   resolves `{ orgId, userId, role, tier }` once per request, and a tenant router is
   the only code that turns that into a database connection.

**Where the dedicated database lives.** Neon recommends a project per tenant,
because only a project gives the company its own compute (no noisy neighbour), its
own region and its own point-in-time restore. A second database inside the
`learn-mcp` project would be cheaper but shares compute and region, so it fixes only
the "own database" clause of a contract. So the retailer gets its **own Neon
project, `learn-mcp-retailer`** (same region as the shared project, Postgres 18),
with the same branch pattern as the shared project (`step-11` for production,
`step-11-dev` for development), its own `stockroom_app` connector role and
password, and its own Hyperdrive config, `learn-mcp-step-11-retailer`, with caching
off. The Worker reaches it through the binding `HYPERDRIVE_RETAILER`.

**Where the tier is recorded.** A `tenants` table (`org_id`, `tier`,
`database_binding`, migration 0008) in the shared database is the catalog. A company
with no row is shared-tier. It stores the binding's *name*, never a connection
string, has the same forced row-level security as the business tables (a company
can read only its own row) and the connector may only read it; the operator changes
a tier with `pnpm db:tenant:set`, which refuses when the company already has rows in
the database it would leave. Every database runs every numbered migration
(`pnpm db:migrate:all`), so the dedicated database has an empty copy of the table
and the demo company's teaching data from migration 0001; only the shared copy is
read.

**How a request finds its database.** `index.ts` builds one tenant router per
request. Its catalog read gives the context its `tier`; every tool's transaction
then goes through `router.forTenant(ctx, work)`, which picks `HYPERDRIVE` or the
company's `HYPERDRIVE_<NAME>` binding and runs `forTenant` there (company set for
the transaction, under row-level security). It fails closed: a binding the Worker
doesn't have, or a tier that changed mid-request, is an error and never a fall back
to the shared database. If the catalog can't be read, `/mcp` answers 503 rather than
guess a tier.

**Honest limits of this design.**
- Row-level security guards rows, not everything else. Keys, caches, logs and
  background messages carry the company by convention (the tenant helpers), and the
  cross-tenant tests are what prove the convention holds.
- Shared-tier companies share one compute: a noisy neighbour is possible until
  per-company limits arrive (Durable Objects, step 11) or the company moves tier.
- Auth data (users, companies, members, tokens) stays in one shared D1 database for
  every tier. An enterprise company's sign-in data is not in its own database.
- Moving a company between tiers is a data copy plus a catalog update. There is no
  automatic migration between tiers in this step: `db:tenant:set` only places a
  company that has no rows yet.
- Every `/mcp` request now reads the catalog once on the shared database (one short
  read-only transaction through Hyperdrive), even `tools/list`. If the shared
  compute is asleep, that first call waits for it to wake.

## 2b. Settings, members and invitations

**Settings.** Each company's currency label, fiscal year start month and sales
threshold live in `company_settings` (migration 0009), one row per company, under
the same forced row-level security, in the company's own database (shared or
dedicated). A company that never saved settings reads the defaults (PKR, July, 0),
marked `source: "default"`; the book's lesson 19.11 would refuse a company with no
row, but companies are created at sign-up in D1 with no onboarding step in Neon, so
defaults are the honest choice here. `get_company_settings` caches the row in Workers
KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings` for 5 minutes, with
the company stored inside the value and checked on every read.
`update_company_settings` (admins only) writes Neon, then deletes that key. KV is
eventually consistent: another Cloudflare location can serve the old copy for up to
about a minute after an update.

**Switching companies.** A token speaks for the company chosen at sign-in for its
whole life. `list_my_companies` lists the user's memberships and tells them to
reconnect the server to work in another; no tool switches.

**Invitations.** `invite_member` and `remove_member` (admins only) write through
Better Auth's database adapter, for the company in the tenant context only, because
the organization plugin's endpoints expect a signed-in browser session, not the
connector's OAuth token. The tools check the caller's admin role (read from D1 on
this request) themselves.

- `invite_member` returns an accept link (`/accept-invitation?id=…`, valid 48 hours).
  **The server sends no email**, so the admin passes the link on.
- The invitee accepts on that page, signed in, through Better Auth's own
  `accept-invitation` endpoint. With `requireEmailVerificationOnInvitation: true`,
  it accepts only when **the signed-in user's email matches the invitation AND is
  verified**. A leaked link is useless to anyone else.
- **Limit:** because the server sends no email, it can never verify an address by
  itself. Email-and-password accounts start unverified, so they can't accept until
  the platform operator, after checking out of band that the person controls the
  mailbox, runs `pnpm auth:verify-email --email … [--remote]`. (On the demo
  deployment this step is switched off: see 2d.) Single sign-on
  (prompt 6) would bring addresses verified by the company's identity provider.
  Adding email sending (a verification email) would remove the manual step.
- `remove_member` deletes the membership and that person's refresh tokens, access
  tokens and saved consent **for this company only**. Their next `/mcp` call is
  refused (membership is checked on every request), and they can't refresh back
  in. An admin can't remove themselves, so a company always keeps an admin. A
  person who isn't in the caller's company gets the same answer as an unknown
  email, so the tool can't be used to find out who has an account.

## 2c. Per-company single sign-on (optional, prompt 6)

**What it does.** Better Auth's SSO plugin (`@better-auth/sso`, OIDC) lets a
company admin link **their company's own identity provider** to **their
organization**, on `/sso-setup`. Better Auth checks that the caller is an admin of
that organization. Staff then press "Sign in with your company account" on the
sign-in page; Better Auth finds the provider by their email's domain, sends them to
it, and on return creates their account and adds them to **that company, as
`member`** (`organizationProvisioning.defaultRole`). They get no personal company.
The rest of the connect flow is unchanged: back to authorize, consent, a token
sealed with that company, and every `/mcp` call re-checks membership and role.
The provider's link lives in D1's `ssoProvider` table (migration `0002`).

**How it differs from step 4's optional SSO.** Step 4 proposed SSO as another way
to *prove who someone is*: any user could register a provider, and it said nothing
about companies. Here the provider belongs to **one company**: only that company's
admin can link it, it can only be linked to that company, and signing in through it
*decides membership* (joins that company as a member) as well as identity. Step 4's
rule still holds: SSO proves identity; our server decides what they may do (the
role comes from our membership table, never from the identity provider).

**Someone in two companies.**
- A token still speaks for one company. A person who is a member of the SSO
  company and of another one sees the company picker when they connect, and
  reconnects to switch (`list_my_companies` says so).
- Signing in through the SSO company's provider only ever adds membership in
  *that* company. It never removes or changes their other memberships, and a
  later SSO sign-in doesn't reset a role an admin changed.
- If they already have a password account under the same email, Better Auth
  **refuses to link** the SSO login to it ("account not linked"), so an identity
  provider can't take over an account it didn't create. They keep their password
  account and can be invited to the SSO company instead.
- Accounts created through SSO are not marked email-verified (the plugin doesn't
  trust the provider's `email_verified` claim by default). They need nothing for
  their SSO company; to accept an invitation to *another* company, the operator's
  `auth:verify-email` step still applies.

**Limits.**
- **Offboarding happens in the identity provider.** `remove_member` removes an SSO
  member here, but their next SSO sign-in adds them back as a member, because the
  provider still vouches for them. Remove them in the company's identity provider
  too (tested).
- **The operator approves each provider's origin** (`SSO_IDP_ORIGINS` in
  `wrangler.jsonc`); the plugin refuses discovery, keys and tokens from any other
  origin. **Domain verification is off**, so an admin could claim an email domain
  that isn't theirs for routing; turning on the plugin's `domainVerification` (a DNS
  TXT check) is the production fix.
- The provider's client secret is stored in D1 (`ssoProvider.oidcConfig`) as Better
  Auth writes it, not encrypted by us.
- SAML is supported by the plugin but not set up or tested here.

## 2d. Demo mode: a judge needs no operator scripts

The deployed server runs with `DEMO_MODE = "true"` (`wrangler.jsonc`), so anyone
checking it (a judge, a prospective client) can test multi-tenancy alone:

- **Every new account gets its own company.** Step 4's rule is unchanged (a personal
  company with the person as admin); on a demo deployment it is named after the email
  (`sana@acme-foods.com` → "Acme Foods", a personal mailbox → "Sana's company"). It
  starts empty. The first tool that needs data answers `NO_DATA` and offers sample
  data; `load_sample_data` (admins only, demo only) copies it in after the user agrees.
- **The plan is chosen on the sign-up page:** Shared (default) or Enterprise (own
  database). An enterprise sign-up gets a `tenants` catalog row naming
  `HYPERDRIVE_RETAILER`, and its sample data is loaded there, not into the shared
  database. All self-serve enterprise sign-ups share that one dedicated database
  (still kept apart by row-level security); a real enterprise customer gets a
  database of its own from the operator.
- **Invitations need no verify-email step:** the invite link (random, single-use,
  48 hours) is the proof, as in most products that email invite links, and the
  signed-in email must still match the invitation exactly. The cost: someone who
  sees a link meant for an address they could register (this server never checks
  mailboxes) could join. With `DEMO_MODE` off, a verified email is required again.

**Which role does it (changed in step 11).** Up to step 10 a third role,
`stockroom_provisioner`, seeded at sign-up through two more Hyperdrive configs. Four
configs per step doesn't fit the free plan's limit of 10, so migration 0016 gives the
connector (`stockroom_app`) two more rights and drops the provisioner's: INSERT on
`staging.flat_sales`, and INSERT on `tenants`. Row-level security still binds both,
so a transaction can only add rows for its own company, and the connector can't
update or delete a catalog row, and a trigger refuses a row for a company that already
has data (which would strand it). **The trade-off:** the role the tools use can now
write a first catalog row for its own empty company, where before it could only read it.
No tool does; `test/demo-mode.test.ts` checks the limits.

With `DEMO_MODE` off (the default in code and in the tests), a new company starts
empty and named after the person, and the operator scripts (`db:tenant:set`,
`db:seed:org`, `auth:verify-email`) do these steps by hand.

## 3. Every place the server touches company data, and how it gets the tenant

Inventory taken from the step 06 code that step 07 starts from.

| # | Where | What it touches today | How it gets the tenant today | Plan for step 07 |
| --- | --- | --- | --- | --- |
| 1 | `/mcp` entry (`index.ts`, `mcp.ts`) | Every call | `requireMcpAuth` verifies the token; `resolveTenant` reads `sub` and `org_id` from it and re-checks membership and role in D1; `TenantSchema.parse` in the handler factory | The one place the tenant is built. Extend to `{ orgId, userId, role, tier, requestId }`: `tier` from the `tenants` catalog, `requestId` generated per request. A token without `org_id`, or a non-member, gets 401 `invalid_token` (already true). |
| 2 | `list_company_members` | D1 `member` + `user` rows | `tenant.orgId` and `tenant.role` from the context; admin check on the server | Unchanged source; joined by `invite_member` and `remove_member` (prompt 5), which write through Better Auth's adapter with the same admin check. |
| 3 | `describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary` (step 17 removed `compare_designs`) | Neon business tables (read) | `runSales` → `forTenant({ databaseUrl, orgId })`: one READ ONLY transaction with the company set locally; queries also filter `org_id = $1` | `forTenant(ctx, work)` asks the tenant router for the connection: shared Hyperdrive for shared tier, the company's own Hyperdrive for enterprise. Tool code doesn't change. |
| 4 | `create_order` | Neon `orders`, `order_items` (write), advisory lock per company | Same as row 3, read-write transaction | Same as row 3. The numbering lock keys on the company, so it works in either database. |
| 5 | New: `list_my_companies` | D1 memberships of the caller | `tenant.userId` | Lists only the caller's memberships and tells them to reconnect to switch. No tool changes the token's company. |
| 6 | `get_company_settings` / `update_company_settings` (built in prompt 5) | Neon `company_settings` (RLS), cached in KV `SETTINGS_CACHE` | Through the tenant router; cache key `tenantKey(ctx, "settings")`, value carries the company and is checked on read | Update is admin-only and deletes the key after the write commits. |
| 6b | `invite_member` / `remove_member` (built in prompt 5) | D1 `invitation`, `member`, OAuth tokens and consents | Better Auth's adapter, every write filtered by `ctx.orgId`; admin role from this request | Accept happens on `/accept-invitation`, signed in, verified matching email only. |
| 7 | Resources | None since step 5 | — | Any future resource is registered inside `buildServer`, so it closes over the context, and any URI carries no company: a guessed URI resolves only within the caller's company. List/read results that depend on the caller get `cacheScope: "private"`. |
| 8 | Prompts | None since step 5 | — | Same rule as resources. |
| 9 | Workers KV | None since step 5 (notes KV removed) | — | Only through `tenantKey(ctx, ...parts)`. No raw key strings in tool code. |
| 10 | Logs | `sales_query_failed` / `sales_write_failed` (`event`, `org`, `kind`, `code`); `pg_client_error` (code only); `oauth_client_registered` (client id) | `tenant.orgId` passed to `logFields` | Add `userId` and `requestId` from the context, and one line per tool call (company, user, tool, outcome, duration; never the token, input or result), as the book's F9 checklist asks. No rows, SQL, messages or connection strings, as now. |
| 11 | Sign-in (`auth.ts`, `pages.ts`) | D1 users, sessions, organizations, members, consents | New user gets a personal company as admin; the choose-company page lists only the user's memberships; `consentReferenceId` and `customAccessTokenClaims` re-check membership before sealing `org_id` into the token, on every refresh too | Unchanged. A person in two companies connects twice. Prompt 5's invitation-accept page will need a signed-in user whose verified email matches the invite. |
| 12 | Scripts: `migrate.ts`, `seed-org.ts` | Neon as the owner role | Operator runs them by hand with a company id | `migrate` loops over every tenant database (shared + each dedicated). Seeding goes to the database the catalog says the company lives in. |
| 13 | `demo-seed.ts` (`copyDemoData`) | Reads the demo company, writes into a new company | Sets `app.tenant_id` per company in turn | Unchanged; called only by the operator's seed script. |
| 14 | Later steps: Durable Objects, queues, Workflows, tasks, events | — | — | `tenantObjectName(ctx)` for object names; every message and run carries a `TenantEnvelope` (`orgId`, `userId`, `requestId`) and the handler re-checks membership before acting. Defined and unit-tested now, used from step 11. |

**Rules every row above keeps.**
- The company comes only from the verified token. No tool, resource or prompt takes
  an `org_id` or `user_id` input, and an argument that names another company is
  refused or ignored, never used.
- Membership and role are read from D1 on every request, so a removed member or a
  demoted admin loses access on their next call, not when their token expires.
- Every store and message is named with the company first (`org:<orgId>:...`),
  built only by the tenant helpers.
- "Not found" reads the same whether the row belongs to another company or doesn't
  exist anywhere.

## 4. Proof: the cross-tenant suite

`test/tenancy/` (run with the rest of the tests: `pnpm test`, the step's `test`
script). Two real companies are built through sign-up, membership and the
catalog: **A, "Shared Traders"** (shared tier, shared database) and **B, "Big
Retail"** (enterprise tier, its own database behind `HYPERDRIVE_RETAILER`). B has
marker rows nobody else has (a customer, an email, a product, an order
`SO-BIGRETAIL-1`, settings in SAR with threshold 777,777), with ids (987,654) far
above anything A's database hands out. Each test acts as A and tries to reach B.
A reply that only repeats A's own input back (an email A typed, a URI A guessed)
counts as no leak.

Result on 2026-12-05: **25 of 25 passed** (whole suite: 333 of 333 in 18 files).

| # | Attempt as A | What stopped it | Result |
| --- | --- | --- | --- |
| 1 | Every read tool (all 10 business questions, all 4 comparisons, schema with staging, summary by month/product/customer, orders, settings, members, my companies), as A's admin and A's member | Tenant context from the token; router sends A only to the shared database; RLS + `org_id = $1` | No B marker in any reply |
| 1 | Guessed ids: `list_orders` filtered by B's customer and product ids | Same; ids are per company | 0 orders, identical to ids nobody has |
| 1 | Forged page cursor pointing at B's order | Cursor is only a position inside A's own orders | Only A's orders |
| 1 | `create_order` with B's customer and product | Customer/product checked inside A's transaction | Refused; no order written in either database |
| 1 | `update_company_settings` as A's admin | Writes A's row only (RLS `WITH CHECK`) | B keeps SAR / 777,777 |
| 1 | `remove_member` on B's member | Adapter lookups filtered by `ctx.orgId` | Same answer as an unknown email; B's member stays |
| 1 | `invite_member` for B's member's email | Invitation written for `ctx.orgId` only | Invitation to A only; B untouched; reply says nothing about B |
| 1 | Any tool with `org_id` = B | Strict input schemas | All 12 tools refuse with a validation error |
| 2 | `resources/list`, `resources/templates/list`, `prompts/list` | The server has no resources or prompts | Empty |
| 2 | Guessed URIs: `note://1`, `note://org:<B>:1`, `order://SO-BIGRETAIL-1`, `stockroom://<B>/orders/…`, `stockroom://<B>/settings`, `ui://stockroom/dashboard` | No resource handler exists | All refused, nothing of B's |
| 2 | Step 3's `summarize_notes` prompt | No prompts | Refused |
| 3 | KV: A's and B's settings keys | `tenantKey` puts the context's company first | Different keys; each value holds its own company |
| 3 | KV: list A's key space; build a key part like `x:org:<B>:settings` | `tenantKey` refuses `:` in a part | Only A's keys; the part is refused |
| 3 | KV: A's update clears the cache | Deletes `org:<A>:settings` only | B's cached copy survives |
| 3 | KV: B's cached value planted under A's key | The value's `org` is checked on read | Ignored; A gets its own settings |
| 4 | `SELECT … FROM orders GROUP BY org_id` (no WHERE) as A, shared database | Forced RLS | Only A's rows |
| 4 | The same query as A against **B's own database** (a routing mistake) | Forced RLS there too (same migrations) | No rows; no B customers |
| 4 | The same with no company set, both databases | Policy compares with an unset value | No rows |
| 4 | `SELECT org_id FROM tenants` as A | RLS on the catalog | B's row hidden |
| 5 | A token with `org_id` = B for A's user | Membership re-checked in D1 | Refused |
| 5 | `organization/set-active` to B with A's session | Better Auth membership check | Refused |
| 5 | `list_my_companies` for A's people | Lists only their memberships | B never offered |
| 5 | A context claiming A is enterprise-tier | Router compares with the catalog | Refused, never routed to B's database |
| 6 | A member B's admin removed: next request, and a queued envelope | Membership re-checked per request and per envelope | Both refused |

The end-to-end token tests in `test/auth.test.ts` cover the same removal with a
real OAuth token (401 on the next call, refresh tokens deleted) and a demoted
admin losing an admin tool on the next call.

**Each check can fail.** Three bugs were planted one at a time and the suite was
run against each; every one was caught, then reverted:

| Planted bug | Tests that failed |
| --- | --- |
| `tenantKey` drops the company (`org:settings`) | 3 KV tests |
| `resolveTenant` skips the membership check | token-for-B refusal, access after removal |
| `remove_member` looks the person up in any company | remove B's member, invite isolation, access after removal |

**Durable Objects (step 11).** Each `UserState` object is named by
`tenantObjectName` from the verified context (`org:<orgId>:user:<userId>`); no
tool takes a company, user or object name. `test/user-state.test.ts` checks that
the same user id in two companies gets two objects and that neither sees the
other's draft, and the strict-input matrix in `test/tenancy.test.ts` covers the
four draft tools. The order a draft becomes is written under row-level security.

**What this suite does not cover.** Anything this step doesn't build yet: queues,
Workflows, tasks and events (steps 12 to 15 extend this suite as they arrive); a second enterprise database; SSO across two companies is covered
in `test/sso.test.ts`, not here.
