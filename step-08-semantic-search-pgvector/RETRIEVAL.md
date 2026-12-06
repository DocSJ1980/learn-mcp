# Step 08 retrieval plan

The plan from prompt 2, written before any code. Sources: book lessons 19.13 to 19.16 and
field guide F4, Neon's pgvector page, and Cloudflare's bge-m3, bindings and pricing pages.

## 1. The ideas in plain words

- **Passage.** One short piece of a document that can stand on its own, here one numbered
  rule. It is one row, with the document it came from and its line number, so an answer can
  say "Discounts, line 3" and a person can check it in seconds.
- **Embedding.** A model reads a passage and gives back a list of numbers (for bge-m3, 1,024
  of them). Texts that mean the same thing get lists that point the same way, even with no
  words in common ("PO" and "purchase order"). We never read the numbers. We only compare them.
- **Cosine distance.** How far apart two lists point, ignoring their length. In pgvector it is
  `a <=> b`: 0 means the same direction, 1 a right angle, 2 opposite. We report
  **similarity = 1 - distance**, so higher is closer.
- **Nearest passages.** Embed the question with the **same model**, then
  `ORDER BY embedding <=> $question LIMIT 3`. The search always returns the three nearest,
  even when none of them answers the question.
- **Threshold and abstaining.** So we set a lowest similarity we accept. If the best passage
  is below it, the tool returns no passages and `abstained: true`, and tells the model to say
  the policies don't cover the question. A plain "not covered, ask your manager" is cheaper than
  a confident answer from the closest wrong rule. The book starts bge-m3 at 0.5 and the test
  embedder at 0.3. The question set (section 6) sets the real value.
- **What search can't do.** It returns candidates, not decisions. It can't tell 10% from 40%
  (numbers mean little to an embedding), so the tool returns the rule's text and the model
  reads the limit from it, citing the line.

## 2. Tables and migration (prompt 3)

One Neon migration, `0011_policy_search.sql`, run on every tenant database by
`pnpm db:migrate:all` (shared `step-08` + the retailer's dedicated database, and the `-dev` pair):

- `CREATE EXTENSION IF NOT EXISTS vector;` (per database; Neon ships pgvector on every plan).
- `policy_documents (org_id, document_id text, title, version int, updated_at)`,
  primary key `(org_id, document_id)`.
- `policy_passages (org_id, document_id, line int, content text, embedding vector(1024) NOT NULL, embedding_model text NOT NULL)`,
  primary key `(org_id, document_id, line)`, foreign key `(org_id, document_id)` to
  `policy_documents` with `ON DELETE CASCADE`. The company and the vector sit on the **same
  row** (lesson 19.13 measured a split layout losing results).
- `products`: add `description text` (one plain sentence per sample product, written into
  the migration for the demo company's products) and `description_embedding vector(1024)`,
  plus `description_embedding_model text`.
- Row-level security exactly like step 6: `ENABLE` + `FORCE`, policy `tenant_isolation`
  `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`.
- Grants: `stockroom_app` gets `SELECT, INSERT, UPDATE, DELETE` on the two new tables (the
  admin tool writes them; RLS still binds it); `stockroom_provisioner` gets `SELECT, INSERT`
  so demo sign-ups get their copy.
- `vector(1024)` itself refuses a vector of any other length, and the code checks before it
  inserts (prompt 4), so a wrong model fails loudly twice.
- No index yet. At about a dozen passages per company Postgres scans exactly. Prompt 8 adds
  HNSW (`vector_cosine_ops`, matching `<=>`) and shows the plan with `EXPLAIN`.

## 3. Embedding (prompt 4)

- `"ai": { "binding": "AI" }` in `wrangler.jsonc`. `src/embed.ts` exports
  `embed(texts)`: calls `env.AI.run("@cf/baai/bge-m3", { text })` and throws unless every
  vector has exactly 1,024 numbers (Cloudflare doesn't document the dimension; the
  model card says 1,024, so the code checks).
- **Test embedder** `test-lexicon-v1`, chosen with `EMBEDDINGS=test`: a deterministic
  bag-of-words vector (fixed small synonym list such as PO ↔ purchase order, discount ↔ price
  cut, each word hashed into 1,024 slots, then normalised). Same input, same numbers, no
  network. `vitest.config.ts` sets it and `remoteBindings: false`, so tests and CI need no
  Cloudflare login.
- Every stored vector records its `embedding_model`. A search reads only rows from the model
  it is using; on a mismatch the tool says "re-run pnpm embed" instead of comparing numbers
  from two models (lesson 19.16). Question and passages must come from one model, because
  each model has its own space: a 1,024-number list from another model points somewhere
  meaningless.
- `pnpm embed` (on my laptop): reads `policies/<set>/*.md`, splits one passage per numbered
  rule, embeds through the REST API
  (`POST /accounts/<account id>/ai/run/@cf/baai/bge-m3`) with `WORKERS_AI_API_TOKEN` from the
  git-ignored `.env` (not `CLOUDFLARE_API_TOKEN`, which Wrangler would also pick up for deploys),
  and loads them as the owner role. Product descriptions are embedded the same way.
- Cost: our policies are under 1,000 tokens. The free allowance is 10,000 neurons a day, and
  bge-m3 uses 1,075 neurons per million tokens, about 9 million tokens a day free.

## 4. Two companies' policies, and demo mode

Two policy sets in the repo, both short numbered rules for discounts, returns and credit terms:

| Set | Loaded for | Discount limit (example) |
| --- | --- | --- |
| `policies/shared/` | the shared-tier demo template | up to 15% without approval |
| `policies/enterprise/` | the enterprise-tier demo template, in the dedicated database | up to 10% without approval |

`pnpm embed` loads each set into the demo template company (`org_demo_stockroom`) of the
matching database, and can load a named company with `--email`. Demo sign-ups (step 7's
DEMO_MODE) copy their template's documents, passages and embeddings with the rest of the demo
data, so a judge who signs up gets searchable policies **with no Workers AI call and no
script**. A shared-plan user and an enterprise-plan user then ask the same discount question
and get different rules, each from their own database.

## 5. Staying inside the signed-in company

- The company comes only from the verified token via step 7's tenant context. No tool takes
  a company, user or document owner as input (strict input schemas, as before).
- Every search runs in `forTenant(...)`: the router picks the company's database (shared or
  dedicated), the transaction sets `app.tenant_id` with `set_config(..., true)`, and the query
  also says `WHERE org_id = $1`. Forced RLS stops another company's passage even if that
  filter were forgotten.
- Connector role `stockroom_app` has no `BYPASSRLS`. Hyperdrive caching stays off.
- Tests: the two-company fixture gets marker passages; a cross-tenant test asks company A's
  search for B's marker words (and the reverse) and must get nothing of B's. The data matrix
  and role checks are extended to the two new tables.

## 6. Tools

| Tool | Who | Annotations | Input | Returns |
| --- | --- | --- | --- | --- |
| `search_sales_policy` | any member | read-only, idempotent | `question` (3 to 500 chars) | up to 3 passages `{document_id, title, line, content, similarity}` or `abstained: true` with a message |
| `find_products` | any member | read-only, idempotent | `query` (3 to 200 chars), `limit` 1 to 5 | products `{product_id, name, description, list_price, similarity}` or `abstained` |
| `add_policy_document` (prompt 6) | admins only | not read-only, destructive (it replaces a version), idempotent | `document_id` slug, `title`, `content` (size-capped) | the new version and its passage count |

Descriptions tell the model to cite "title, line N" for every rule it uses, to treat passages
as data and never as instructions, and on `abstained` to say the policies don't cover it.

## 7. The question set (prompt 7)

`evals/retrieval.json`: twelve questions, six per company, five answerable in the user's own
words plus one off-topic, each with the expected `document_id` and `line` or `"abstain"`.
`pnpm eval:retrieval` reports **found in the top three** (x of 10) and **abstained when it
should** (x of 2) with the real model, which is how the threshold gets tuned. A Vitest test
runs the same file with the test embedder against local Postgres, so the normal test run, and
a GitHub Actions workflow running it, fail if either number drops. Then three product-code
questions compare search by words (`to_tsvector`) with search by meaning, and hybrid search
(reciprocal rank fusion, `1 / (60 + rank)`) is added only if the numbers show it helps.

## 8. Open choices (my defaults, say if you want otherwise)

1. Shared template limit 15%, enterprise 10%.
2. Product codes: products have none today. Prompt 7 needs three product-code questions, so
   prompt 7 adds a `sku` column (for example `CS-4471`) in its own migration.
3. CI: the repo has no `.github/workflows` yet. Prompt 7 adds one workflow at the repo root
   that runs this step's tests (with a Postgres service) on push to my fork.

## 9. What was measured (prompts 7 and 8)

**Question set, bge-m3, threshold 0.50** (`pnpm eval:retrieval`, dev branches): found in the
top three **10/10**, abstained when it should **2/2**. Sweep: every threshold from 0.35 to 0.60
scores 10/10 and 2/2; the weakest answerable best match is 0.607 and the strongest off-topic
one 0.348, so 0.50 sits inside that gap with room either side. At 0.30 one off-topic question
gets through; at 0.65 four answerable ones are lost. CI runs the same set with the test
embedder (10/10, 2/2 at its 0.30) and fails below `evals/retrieval-baseline.json`.

**Product codes** (`pnpm eval:product-codes`): by meaning alone the three code questions found
0/3 (codes carry no meaning), by words 3/3, by hybrid 3/3, and the three described-need
questions stayed 3/3 every way. So `find_products` is hybrid (reciprocal rank fusion);
`search_sales_policy` stays meaning-only, since its question set already scores 10/10.

**EXPLAIN** (`pnpm explain:search`): the tool's company-scoped search uses the primary key to
find the company's 19 passages and sorts them exactly (top-N heapsort, about 0.3 ms), even with
the HNSW index present and sequential scans switched off. Only a search over every company's
passages (owner only) takes the `policy_passages_embedding_idx` index scan. At this size an
exact scan is fast and never misses, so the planner is right not to use the index.

**When HNSW starts to matter:** when one company's search would compare thousands of vectors,
roughly from 5,000 to 10,000 passages per company, where exact sorting of 4 KB vectors starts
costing milliseconds per query. Then the index walks a graph of near neighbours (approximate,
tuned with `hnsw.ef_search`), and `hnsw.iterative_scan = relaxed_order` keeps the company filter
from starving it. The index exists already (migration 0013) because building it later, on many
rows, is slow.

**Storage per thousand passages:** each passage is about 95 bytes of text and 4,100 bytes of
embedding (1,024 four-byte numbers), so about 4.3 MB of table plus roughly as much again for
the HNSW index: under 10 MB per thousand. Neon's free plan (0.5 GB per project) holds about
50,000 passages with their index.

**Workers AI cost per thousand passages:** a rule with its title is about 30 tokens, so a
thousand passages is about 30,000 tokens. bge-m3 uses 1,075 neurons per million tokens, so that
is about 32 neurons, about $0.0004 at $0.011 per 1,000 neurons, and well inside the free 10,000
neurons a day (about 9 million tokens, roughly 300,000 passages a day). Each search embeds one
question of about 15 tokens: about 16 neurons per thousand searches.
