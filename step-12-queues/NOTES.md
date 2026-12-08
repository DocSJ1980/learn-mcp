# Step 12: Background work with Queues — notes

**Live MCP URL:** https://learn-mcp-step-12.jennieaussie135-cad.workers.dev/mcp

**Done when:** An admin hands the server a CSV of past orders and gets an import ID straight away, the rows are imported in the background, and the status shows which rows failed and why, with no order imported twice.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account, say yes when you are offered sample data, then import [`samples/orders-2024.csv`](samples/orders-2024.csv). [LIVE-TEST.md](LIVE-TEST.md) has the prompts and the result to expect.

## What I built

Stockroom's new customers come with years of orders in a spreadsheet. If one tool call tries to insert thousands of rows, it times out and leaves half an import behind. So in this step the import moved to the background, on Cloudflare Queues: the tool takes the CSV, answers in a second with an import ID, and the rows are written a batch at a time while the chat keeps going. I didn't invent this design myself. The README's prompts did the heavy lifting, I worked through them one by one with Claude, then tested the result in Claude and ChatGPT with the sample file.

- **`bulk_import_orders`** (admins only) checks the CSV's header and size, records an `imports` row in Neon, and puts the rows on the `learn-mcp-step-12-order-imports` queue in messages of up to 50 rows. It answers straight away with the import ID.
- **A queue consumer** in the same Worker writes the orders, one transaction per message, and records every bad row with the reason it failed.
- **A dead-letter queue** (`learn-mcp-step-12-order-imports-dlq`) with its own consumer. A message that fails four times is closed out with its rows marked failed, so the import still finishes instead of waiting forever.
- **`get_import_status`** shows rows imported, rows failed with reasons and rows still waiting, and whether the import has finished. It lists the first 10 failures and counts the rest by kind.

What I saw in both apps: the sample file (65 rows) came back with 60 rows imported as 29 orders and 5 rows failed, each with a reason I could act on. Importing the same file again added nothing.

## Choices I made

- **One CSV row is one order line.** Rows with the same `order_ref` make one order, and they always travel in the same message, so an order is imported whole or not at all.
- **Idempotent by import ID and row number.** Each row's `import_rows` entry is written in the same transaction as its order, so a message delivered twice finds its rows done and changes nothing. Counts are counted from those tables, never kept as counters. An `order_ref` already in the company is reported as "Already exists", so importing the same file twice never doubles an order.
- **What retries and what doesn't.** A bad row is recorded and never retried, because it would fail again. A database that doesn't answer is retried with a growing delay (30, 60, 90 seconds), then goes to the dead-letter queue.
- **Admins only.** Loading years of orders is a company-wide change. It also gives the run-time re-check two things to catch, a removed user and a demoted one.
- **Gentle on Neon and the free plan.** Batches of 5 messages, at most 2 consumers at once, and 50 rows a message. A 2,000-row import is about 40 messages, or 120 of the free plan's 10,000 queue operations a day.
- **A third Cloudflare account.** My second account had used all 10 free Hyperdrive configs, so this step deploys to a new free account (pinned with `account_id` in `wrangler.jsonc`). Steps 1 to 11 keep running where they are.

The full plan is in [IMPORTS.md](IMPORTS.md).

## Tenant isolation

- Every message carries the step 7 tenant envelope (company, user, request ID), built from the verified token. No CSV column can name a company: an unknown column such as `company` is refused.
- Before writing, the consumer resolves the envelope again, checks that the import belongs to that company and that user, and writes through the tenant router, so row-level security applies.
- `imports`, `import_batches` and `import_rows` carry `org_id`, with row-level security forced (`0017_order_imports.sql`). The role check test makes sure no new table can skip that.
- `test/imports.test.ts` sends a forged message naming company B with company A's import. Nothing is written in B. B's admin can't see A's import status.

## Authority at run time

The consumer reads the user's membership and role from D1 before every message, not the role they had when they started. `test/imports.test.ts` starts a 120-row import (3 messages) and:
- removes the user after the first message: the other two are refused, 50 rows are imported, 70 are marked "Refused", and the import ends as stopped, with the reason;
- demotes the admin to member after the first message: the same, with "no longer an admin";
- adds the user back after a refusal: the import stays stopped.

## File uploads, later

The CSV travels as text inside the tool call, so it passes through the model's context. That is why there is a limit of 200,000 characters and 2,000 rows. Once clients support MCP's File Uploads extension, `bulk_import_orders` would change like this:
- it would hand the client a pre-signed upload URL for Cloudflare R2, under a key such as `org:<orgId>:imports:<importId>.csv`, built with the tenant helper;
- the client would send the file straight there, so the bytes never pass through the model;
- the queue message would carry the R2 key in place of the rows, and the consumer would read its part of the file from R2. The limit could then grow to whole order histories.

## Queue or Workflow

An import is many independent pieces (orders) that can be done in any order, so a queue fits. A Workflow (step 13) suits one job with ordered steps and waits, such as "import, then email a summary, then wait for approval".

## Files

- `src/imports.ts` (the tool's CSV checks and messages), `src/import-consumer.ts` (both consumers), `src/import-status.ts`
- `db/migrations/0017_order_imports.sql`
- `test/imports.test.ts`
- `samples/orders-2024.csv`, `IMPORTS.md`, `LIVE-TEST.md`
- `.github/workflows/step-12.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 515 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP12_DATABASE_URL for production
pnpm exec wrangler queues create learn-mcp-step-12-order-imports
pnpm exec wrangler queues create learn-mcp-step-12-order-imports-dlq
pnpm run deploy
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of my screenshots for that client at full size, three to a row, read left to right and top to bottom.

**`claude.png`** (Claude Desktop, alice@aliceretail.test, company "Aliceretail", shared plan):

1. Row 1: sign-up with the demo banner; "Allow access?" for Aliceretail; Claude's "One last check".
2. Row 2: "Show me my latest orders" answered with NO_DATA and an offer, then the sample data loaded (304 orders); `orders-2024.csv` attached and **the import started**: import ID `b2f9d7c0…`, 65 rows, 34 orders, 2 batches, without waiting; the **status while running**: 1 of 2 batches done, 45 rows imported, 15 waiting, and the **5 failed rows with their reasons** (rows 7, 16, 25, 34, 43).
3. Row 3: the **same file imported again**: the first import shown finished, a new import ID, and its status: 0 of 65 imported, failures counted by kind (29 "Already exists", 31 "Order not imported", plus the same 5 problems); Claude's summary that nothing was imported twice.

**`chatgpt.png`** (ChatGPT, bilal@bigretail.test, company "Bigretail", enterprise plan with its own database):

1. Row 1: sign-up with the enterprise plan chosen; "Allow access?" for Bigretail; "show me my past orders" answered with NO_DATA, then the sample data loaded.
2. Row 2: `orders-2024.csv` attached and ChatGPT asking to allow the import call; **the import queued** with ID `868ff712…`, and a first status check while it **ran** (0 of 2 batches, 65 waiting); the **finished status**: 60 rows imported as 29 orders, **5 failed rows with reasons**, 2 of 2 batches.
3. Row 3: the **same file imported again** in a new chat: the approval prompt, then the finished status (0 imported, 65 failed) with the failures by kind, ending "The second import created no new orders".

## Practice

I will review those later from step 1.

## Reflection

**Learned:** A queue can hand the same message to my code twice, so I can't count on "it only runs once". What makes it safe is the database: each row is saved with its import ID and row number, so a repeat finds it already done and changes nothing.
**Hard:** Stopping an import when the person who started it is removed halfway through. It only worked once the consumer checked their role again for every batch, and the test delivered the batches one at a time, removing the user in between.
**Next on my own:** Pre-signed uploads to Cloudflare R2, from Cloudflare's R2 documentation, so big files can skip the chat once clients support MCP file uploads.
