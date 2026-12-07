# Step 08: Search by Meaning with pgvector — notes

**Live MCP URL:** https://learn-mcp-step-08.iffybutt1990.workers.dev/mcp

**Done when:** Each company can ask its own sales policies a question in its own words and get the right rule back with its document and line, or a plain "the policies don't cover this" when nothing fits. The search never shows one company another company's passage, on the shared database or the dedicated one. A fixed question set measures it, and CI fails when it gets worse.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account in Claude and another in ChatGPT, pick a plan on the sign-up page, and each new company gets sample sales data and its plan's sample policies, already embedded. [LIVE-TEST.md](LIVE-TEST.md) has the prompts and what each one should return.

**Project defence (milestone):** _link to be added_

## What I built

Stockroom's customers kept asking things their tables can't answer: can I give this discount, can this be returned, how long do they have to pay. In this step my server answers those from each company's own policy documents, searched by meaning, and always says which rule it used. The step's README prompts did the heavy lifting: I worked through them one by one with Claude, read each plan before it was built, tested it live in both clients, and changed what didn't fit.

- **pgvector on Neon** (migration 0011). `policy_documents` and `policy_passages` hold one passage per numbered rule, each with its document, line, text, a `vector(1024)` embedding and the model that made it. The company is in every key and in the foreign key, and row-level security is forced on both tables with the same `USING` / `WITH CHECK` policy as step 6. Products got a one-sentence description and its embedding.
- **Embeddings with bge-m3 on Workers AI** (`src/embeddings.ts`). Inside the Worker through the `AI` binding; from my laptop (`pnpm embed`) through the REST API, with the token kept in the git-ignored `.env` as `WORKERS_AI_API_TOKEN`. Every vector is checked to have exactly 1,024 numbers, or the load fails loudly.
- **A deterministic test embedder** (`test-lexicon-v1`), chosen with `EMBEDDINGS=test`. Tests and CI run with `remoteBindings: false`, so they need no network and no Cloudflare login.
- **Two sets of sample policies** (`policies/shared`, `policies/enterprise`): discounts, returns and credit terms as numbered rules. The shared plan allows up to 15% without approval, the enterprise plan 10%. `pnpm embed` loads each set into its database's demo company, and demo sign-ups copy their plan's set with the embeddings, so a new company can search straight away.
- **Three tools:**
  - `search_sales_policy` (read-only): up to three passages with document, line, similarity and a citation such as "Discounts, line 4", or `abstained: true` with a message telling the model to say the policies don't cover it.
  - `find_products` (read-only): products by meaning from their descriptions, and by code through search by words (hybrid, see below).
  - `add_policy_document` (admins only): splits a Markdown document into one passage per rule, embeds it and replaces the company's previous version in one transaction.
- **A question set in CI** (`evals/retrieval.json`, `pnpm eval:retrieval`, `test/retrieval-eval.test.ts`, `.github/workflows/step-08.yml`).
- **HNSW indexes** (migration 0013) and an `EXPLAIN` script (`pnpm explain:search`).

## Choices I made

- **One passage per numbered rule.** The rule's number is its line, so a citation names exactly one rule however the file is wrapped. Each passage is embedded with its document's title in front ("Returns: …"), so a rule keeps its topic.
- **The question is embedded before the transaction opens.** A slow model call never holds a database connection.
- **Every vector records its model.** A search only compares vectors from the model it is using. If the stored vectors came from another model, the tool says to re-embed instead of returning noise.
- **One policy set per plan, copied at sign-up.** Judges get a working search with no script and no model call at sign-up, and the same question gets each company's own rule.
- **Product codes** (migration 0012, `SR-1001` to `SR-1013`). Prompt 7 needed product-code questions and the products had no codes, so I added them.
- **Hybrid search only where it helped.** See the trial below. Policy search stays meaning-only because its question set already scores 10/10.
- **pgvector's functions needed a grant.** Step 6 stopped new functions being runnable by everyone, and that also blocked pgvector's own functions (even casting text to `vector`). Migration 0011 grants them to the two Worker roles only.
- **Tests run on a pgvector Postgres** (`pgvector/pgvector:0.8.7-pg18`, the same pgvector version as Neon), in a new container on port 5434.

## Retrieval results

The question set has twelve questions, six per company: five the policies answer, asked in a user's own words, and one they don't.

| Run | Found in the top three | Abstained when it should | Threshold |
| --- | --- | --- | --- |
| bge-m3 (`pnpm eval:retrieval`, dev branches) | **10/10** | **2/2** | **0.50** |
| Test embedder (CI) | 10/10 | 2/2 | 0.30 |

**Why 0.50.** A sweep (`pnpm eval:retrieval --sweep`) scored 10/10 and 2/2 at every threshold from 0.35 to 0.60. The weakest best match on an answerable question was 0.607, and the strongest on an off-topic one 0.348, so 0.50 sits inside that gap with room either side. At 0.30 an off-topic question gets through; at 0.65 four answerable ones are lost. It is also the book's starting value for bge-m3.

**CI fails on a drop.** `evals/retrieval-baseline.json` holds both runs' numbers. I checked it by raising the test threshold to 0.6: the test failed at 4/10.

**A limit I found.** The threshold catches off-topic questions well ("staff annual leave" scores about 0.40 and abstains). But a question close to the policies' subject that they don't answer, such as "when does an order ship?" before a delivery policy existed, scored about 0.58 and returned the nearest rules instead of abstaining. The tool's message tells the model to say so if the rules don't answer the question, but the threshold alone doesn't catch it. A fuller question set with near-miss questions would be the next step.

**Search by words beside search by meaning** (`pnpm eval:product-codes`, `evals/product-codes.json`):

| Search | Product-code questions | Described-need questions |
| --- | --- | --- |
| Meaning only | 0/3 | 3/3 |
| Words only | 3/3 | 3/3 |
| Hybrid (reciprocal rank fusion) | 3/3 | 3/3 |

Codes like `SR-1011` mean nothing to an embedding, so hybrid helped without losing anything, and `find_products` now uses it. Each product says whether it matched by meaning, by words or both.

## Indexes and cost

- **EXPLAIN.** The tool's company-scoped search finds the company's 19 passages through the primary key and sorts them exactly (about 0.3 ms), even with the HNSW index present and sequential scans off. Only a search over every company's passages uses `policy_passages_embedding_idx`. At this size the exact scan is right.
- **When HNSW matters.** From roughly 5,000 to 10,000 passages per company, when sorting thousands of 4 KB vectors starts to cost real time. I built the index now because building it later on many rows is slow.
- **Storage per thousand passages.** About 95 bytes of text and 4,100 bytes of embedding each: about 4.3 MB of table, under 10 MB with the index.
- **Workers AI cost per thousand passages.** About 30,000 tokens, about 32 neurons, about $0.0004, well inside the free 10,000 neurons a day.

Details are in [RETRIEVAL.md](RETRIEVAL.md), section 9.

## Tenant isolation

- The company comes only from the verified token, as in step 7. No tool takes a company or user id, and every input schema is strict.
- Every search runs inside `forTenant` through the tenant router: the company's own database (shared or dedicated), with `app.tenant_id` set for that transaction only, and `WHERE org_id = $1` in the query too.
- `policy_documents` and `policy_passages` have forced row-level security with `USING` and `WITH CHECK`. The connector role has no `BYPASSRLS`, and Hyperdrive caching stays off.
- **Tests that prove it:**
  - `test/policy-search.test.ts`: one company asks in the exact words of another company's marked passage and gets nothing of it, while the owner of that passage finds it.
  - `test/tenancy/cross-tenant.test.ts`: the enterprise company's secret rule and product, on its own database, never appear in the shared company's searches. The same question returns 15% for one and 10% for the other. An admin writing a document with the other company's document id only writes their own.
  - `test/policy-tables.test.ts`: a passage can't be written for another company, or point at another company's document.
- **Live:** the delivery document I added as the Claude user never appeared in the ChatGPT user's search.

## Files

- `db/migrations/0011_policy_search.sql`, `0012_product_codes.sql`, `0013_vector_indexes.sql`
- `src/embeddings.ts`, `src/policies.ts`, `src/policy-search.ts`, `src/product-search.ts`, `src/retrieval-eval.ts`
- `policies/` (the sample policies), `evals/` (question sets and baselines)
- `scripts/embed.ts`, `scripts/eval-retrieval.ts`, `scripts/eval-product-codes.ts`, `scripts/explain-search.ts`
- `RETRIEVAL.md` (plan and measurements), `LIVE-TEST.md` (judge walkthrough)
- `.github/workflows/step-08.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 413 tests, including the question set with the test embedder
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP08_DATABASE_URL for production
pnpm embed                   # load and embed the sample policies and product descriptions (needs WORKERS_AI_API_TOKEN)
pnpm eval:retrieval --sweep  # the question set with bge-m3, and the threshold sweep
pnpm eval:product-codes
pnpm explain:search
pnpm deploy
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of my screenshots at full size, three to a row, read left to right and top to bottom. I made them with a small script kept outside this repo.

**`claude.png`** (the Claude user, company "Stockroom", shared plan):

1. Row 1, left: our "Allow access?" page for Claude, naming the company, Stockroom.
2. Row 1, middle: Claude Desktop's "One last check" before it opens the connection.
3. Row 1, right: "Can I give a brand-new customer 20% off their first order?" No: at most 10% on a first order, citing Discounts, line 4, with lines 1 and 2 explaining why approval doesn't help. One of Claude's two calls failed and it retried. Then "staff annual leave" abstains (best match 0.403, below the 0.5 threshold).
4. Row 2, left: "What do we sell for washing clothes?" finds Laundry Powder 1kg (SR-1011), and "Do we stock SR-1013?" finds Saffron 1g by its code. Then "How much discount can a sales rep give without approval?": up to 15%, Discounts, line 1.
5. Row 2, middle: as admin, adding a "Delivery" policy with `add_policy_document`, then "When does an order placed in the morning ship?" cites Delivery, line 1.

**`chatgpt.png`** (the Codex app, my ChatGPT client, as bilal@bigretail.test, company "Bigretail", enterprise plan):

1. Row 1, left: the sign-up page with **Enterprise: your data in its own database** chosen.
2. Row 1, middle: our "Allow access?" page for ChatGPT, naming Bigretail.
3. Row 1, right: the same first-order question. No: a new customer's first order gets no discount, Discounts, line 4, with the `search_sales_policy` result expanded.
4. Row 2, left: "staff annual leave" abstains, and the answer says the policies don't cover it. Then the washing-clothes product search.
5. Row 2, middle: Saffron by its code SR-1013, then "How much discount can a sales rep give without approval?": up to 10% in this company, Discounts, line 1.
6. Row 2, right: adding the "Delivery" policy as Bigretail's admin.
7. Row 3, left: "When does an order placed in the morning ship?" cites Delivery, line 1, from Bigretail's own document.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** Search by meaning is three separate decisions, not one: how documents are split, which model embeds both sides, and where the threshold sits. Each needs its own measurement, and a fixed question set is the only honest way to know a change helped.
**Hard:** Getting pgvector to work under the rules from earlier steps. Step 6 had stopped new functions being runnable by everyone, and that quietly blocked pgvector's own functions until we granted them to the two roles. Picking the threshold was hard too, until the sweep showed the gap between the weakest right answer and the strongest off-topic one.
**Next on my own:** MCP Apps and React widgets for step 09. I will read the MCP Apps overview (modelcontextprotocol.io/extensions/apps/overview) and the ext-apps SDK examples on GitHub before starting it.
