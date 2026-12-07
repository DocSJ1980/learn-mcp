# Step 11: Per-user state with Durable Objects — notes

**Live MCP URL:** https://learn-mcp-step-11.docsj1980.workers.dev/mcp

**Done when:** A signed-in user builds an order over several messages and submits it once, and the 21st write call within a minute is refused with a time to retry.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account, ask about your sales, and say yes when you are offered sample data. [LIVE-TEST.md](LIVE-TEST.md) has the prompts.

## What I built

Reps build an order over several messages, and a runaway script should not be able to hammer the write tools. The step's README prompts did the heavy lifting: I worked through them with Claude, then tested in Claude and ChatGPT.

- **`UserState`**, a Durable Object, one per company and user (`src/user-state.ts`), holding the draft order and the rate-limit count.
- **Four tools:** `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`, which records the order through the same code as `create_order`.
- **A rate limit** of 20 write calls per user per minute, checked first by every write tool.
- **An alarm** that clears a draft left untouched for 24 hours.

## Choices I made

- **The object's name comes from the token**, `org:<orgId>:user:<userId>`, never from a tool argument. It is application state, not an MCP session, so `/mcp` stays stateless and the draft survives a reconnect.
- **One order per draft.** The draft's id is saved on the order (`0015_order_draft_id.sql`), so a retried or double submit finds the first order.
- **A sliding window**, so there is no moment at the turn of a minute where 40 calls get through.
- **Fewer Hyperdrive configs.** I was at 8 of the free plan's 10 and each step used 4. Sample data is now offered on first use and loaded by the app's own database role, so a step needs 2. The cost: that role can now record the plan of a brand-new, empty company (`0016_app_role_sample_data.sql`; limits in [TENANCY.md](TENANCY.md)).

## Tenant isolation

- Every Durable Object is named with `tenantObjectName` from the verified company and user. No tool takes a company, user or object name.
- `test/user-state.test.ts` checks that the same user id in two companies gets two objects and neither sees the other's draft.
- Orders and sample data are written under row-level security. The cross-tenant suite passes.

## Files

- `src/user-state.ts`, `src/draft-order.ts`, `src/sample-data.ts`
- `db/migrations/0015_order_draft_id.sql`, `db/migrations/0016_app_role_sample_data.sql`
- `test/user-state.test.ts`
- `LIVE-TEST.md`
- `.github/workflows/step-11.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 483 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP11_DATABASE_URL for production
pnpm run deploy
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of my screenshots for that client at full size, three to a row, read left to right and top to bottom.

**`claude.png`** (Claude Desktop, alice@stockroom.test, company "Stockroom", shared plan):

1. Row 1: sign-up with the demo banner; "Allow access?" saying the company starts empty; Claude's "One last check".
2. Row 2: "Show me my latest orders" answered with NO_DATA and an offer, then **sample data loaded** after I said yes; the **draft started** for Al-Noor Mart and 5 Basmati Rice added; 2 Cooking Oil and 3 more rice added (rice now 8), the draft shown, and **submitted** as SO-1304.
3. Row 3: the **rate limit**: 30 clear_draft calls at once, refused after 20 with "RATE_LIMITED: you have made 20 changes in the last minute… Try again in 19 seconds".

**`chatgpt.png`** (ChatGPT, bilal@bigretail.test, company "Bigretail", enterprise plan with its own database):

1. Row 1: sign-up with the enterprise plan chosen; "Allow access?" for Bigretail; the empty company offered sample data, and the orders table after I agreed.
2. Row 2: sample data loaded and the **draft started**; 5 rice, then 2 oil and 3 more rice added; the draft shown and **submitted** as SO-1304.
3. Row 3: the **rate limit**: 25 clear_draft calls in batches of 5; calls 1 to 20 succeeded and call 21 was refused with "RATE_LIMITED: you have made 20 changes in the last minute, the most allowed. Nothing was changed…".

## Practice

I will review those later from step 1.

## Reflection

**Learned:** A stateless server can still keep state, as long as it lives in a named object that comes from who is signed in, not from what the model says.
**Hard:** The free plan ran out of Hyperdrive configs. I got past it by asking why each step needed four, and moving sample data to an offer on first use.
**Next on my own:** Compare my limit with Cloudflare's rate limiting binding, using its documentation.
