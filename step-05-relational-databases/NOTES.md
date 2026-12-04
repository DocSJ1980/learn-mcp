# Step 05: Relational Databases and Normal Forms with Neon — notes

**Live MCP URL:** https://learn-mcp-step-05.iffybutt1990.workers.dev/mcp

**Done when:** Migrations running on new branch without any issue, Server replies without any error to the business questions to test various tools._

## What I built

Honestly, it took me some time to understand what this step wanted and what we were actually supposed to build. "Relational databases and normal forms" sounded like theory, and at first I couldn't see how it fit into an MCP server. The prompts in the README did the heavy lifting: each one took exactly one piece (connect to Neon, load the messy spreadsheet, normalize it one form at a time, add the tools, deploy), so by the end the picture was clear. The server now answers real business questions from a properly designed database, and I can show exactly why the old spreadsheet gave wrong answers.

- **Neon Postgres as the business database.** The Worker connects to Neon with node-postgres (`pg`): one client per request, an error listener on every client, and every query inside a `BEGIN READ ONLY` transaction. Auth stays in D1; the KV notes tools, their `note://` resources and the `summarize_notes` prompt from steps 2 to 4 are gone, replaced by sales data.
- **A migration runner** (`pnpm db:migrate`) that applies the numbered SQL files in `db/migrations/` in order, once each, and records each file and its checksum in `schema_migrations`.
- **A year of sales, normalized.** Migration 0001 loads a flat spreadsheet of 2025 sales; 0002, 0003 and 0004 take it through 1NF, 2NF and 3NF to five tables (`categories`, `customers`, `products`, `orders`, `order_items`), each row owned by a company through `org_id`; 0005 puts the company in the flat sheet's key and adds table descriptions.
- **Three read-only tools** for the signed-in user's company:
  - `describe_schema`: tables, columns, primary keys, foreign keys and unique constraints, with row counts for my company.
  - `answer_business_question`: one of ten named questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `price_changes`, `slow_movers`, `inactive_customers`), each a fixed, parameterized query.
  - `compare_designs`: runs one of four questions against the flat sheet and the normalized tables and reports the differences and the anomaly behind them.
- `list_company_members` from step 04 stays, for admins.

## Choices I made

- **`pg`, not Neon's serverless driver.** Cloudflare recommends node-postgres with Hyperdrive (version 8.16.3 or later; this step pins 8.23.1). Step 6 adds Hyperdrive and only the connection string changes. Without Hyperdrive each request opens its own connection, which is slower but acceptable for now.
- **An error listener on every client.** Without one, `pg` on Workers threw "This socket has been closed" after `end()` as an unhandled error and failed the request; with one, a dropped connection is only logged.
- **Our own migration runner** (about 60 lines, `src/migrations.ts` and `scripts/migrate.ts`) instead of a library: plain SQL files that read as the normalization walkthrough, one transaction per file, a lock so two runs can't overlap, and a refusal if a file that already ran was edited. A mistake is fixed with a new migration, as 0005 does.
- **Fixed SQL only.** No tool accepts SQL, a table name or a company id. Every input is an enum, a boolean or a bounded number, and the company comes from the verified token.
- **Direct (not pooled) Neon connections with `sslmode=verify-full`.** The runner takes a session lock, which a transaction pooler doesn't keep.
- **Own branches.** `step-05` is what the deployed server reads; `step-05-dev` is for experiments. Each later step gets its own branch from this one.
- **Tests against a real database, not a mock.** Each test run creates its own database on a local Postgres 18 (Podman), runs the real migrations on it, and drops it at the end.

## Normalization walkthrough: 1NF, 2NF and 3NF

The demo company's sales for 2025 arrive as one flat sheet, `staging.flat_sales` (migration `0001`): 604 rows, one per order line, with the customer's name, email and city and the product's name, category and price typed again on every row. The queries in `db/anomalies.sql` show what that costs:

- **Update anomaly.** Al-Noor Mart moved in October and only the new rows were typed with the new city, so the sheet says Rawalpindi on 42 rows and Islamabad on 13. Fixing it means updating all 55 rows and missing none.
- **Insert anomaly.** A new product (Green Tea 500g) can't be recorded until someone orders it: the row needs an order id, a date and a customer.
- **Delete anomaly.** Cancelling order SO-1303 deletes the only rows that say Rawal Organics or Saffron 1g exist.

Each normal form below is one migration in `db/migrations/`, applied in order by `pnpm db:migrate`.

### First normal form (`0002_first_normal_form.sql`)

**Rule.** Every cell holds one value, and there are no repeating groups.

**What breaks it.** `product_name`, `category`, `unit_price` and `quantity`. Three rows (SO-1300, SO-1301, SO-1302) list several products in one cell, for example `Sugar 1kg, Red Lentils 1kg` with quantities `10, 6`. Nobody can total those quantities or find every sale of Sugar without splitting text.

**Fix.** `staging.order_lines_1nf` has one row per product per order, with typed columns (`numeric` prices, `integer` quantities). The four lists are split together, so the first name goes with the first price and quantity: 604 sheet rows become 608 lines. The table now has a real key, `(org_id, order_id, product_name)`.

### Second normal form (`0003_second_normal_form.sql`)

**Rule.** In 1NF, and every non-key column depends on the whole key, not on part of it.

**What breaks it.** With the key `(org_id, order_id, product_name)`:

- `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_id)`: every line of one order has the same date and customer.
- `category` depends only on `(org_id, product_name)`: Sugar is Staples on every order.
- `unit_price` and `quantity` need the whole key (this product, on this order), so they stay.

**Fix.** One table per part of the key: `staging.orders_2nf` (304 orders), `staging.products_2nf` (13 products) and `staging.order_lines_2nf` (608 lines), with foreign keys from the lines to both.

### Third normal form (`0004_third_normal_form.sql`)

**Rule.** In 2NF, and no non-key column depends on another non-key column.

**What breaks it.**

- In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, which is not the key. Al-Noor Mart's city is still copied onto each of its orders, so the update anomaly is still possible.
- In `products_2nf`, `category` is a name typed once per product. A category is a thing of its own (it exists before it has a product), so it gets its own table.

**Fix.** The five tables the server uses, in the `public` schema:

- `categories`: 6 rows.
- `customers`: 12 rows. Each customer is stored once. Al-Noor Mart's city is the one on its latest order, Islamabad.
- `products`: 13 rows, each pointing at its category. `list_price` is today's catalog price.
- `orders`: 304 rows, each pointing at a customer.
- `order_items`: 608 rows, each pointing at an order and a product.

Nothing is lost: the order items add up to the same revenue as the 1NF lines, PKR 5,382,260.00 (a test checks this).

### The copy we keep on purpose: `order_items.unit_price`

3NF would move the price to `products` and look it up from there. But the price on an order line is a different fact: the price **this sale** was made at. Cooking Oil 1L went from PKR 620 to 680 in July 2025. If order items read the catalog price, every invoice from January to June and last year's revenue would change silently. So `products.list_price` is today's price (680), and `order_items.unit_price` keeps 620 on the old sales and 680 on the new ones.

### The company in every key (book lesson 19.7)

Every table starts with `org_id`, the company from step 4, and it is part of every primary key and every foreign key. For example, `order_items` has the primary key `(org_id, order_id, product_id)`, and its foreign keys are `(org_id, order_id) → orders` and `(org_id, product_id) → products`. An item can therefore only point at an order and a product of the same company. The database itself refuses a row that points across companies, and a test proves it. The sample data belongs to the demo company `org_demo_stockroom`.

### Constraints

- **NOT NULL** on every column. An order can't exist without a customer and a date.
- **CHECK.** `quantity > 0`, `unit_price > 0` and `list_price > 0`. Names, cities and order ids can't be blank, and emails must look like `x@y`.
- **UNIQUE.** One customer per email, one product name and one category name, each per company.
- **FOREIGN KEY.** As in the diagram below, always including `org_id`.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        integer category_id PK
        text name "UNIQUE per org"
    }
    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email "UNIQUE per org"
        text city
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name "UNIQUE per org"
        numeric list_price "today's price, > 0"
    }
    orders {
        text org_id PK, FK
        text order_id PK
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        text order_id PK, FK
        integer product_id PK, FK
        integer quantity "> 0"
        numeric unit_price "price at the time of sale, > 0"
    }
```

## Tenant isolation

- **Where the company comes from:** only the verified token's `org_id`. No tool takes a company or user id.
- **In every query:** every tool's SQL filters on `org_id = $1`, with `$1` set by the server from the token.
- **In every key:** each table's primary key starts with `org_id`, and every foreign key includes it (for example `(org_id, order_id) → orders`), so the database itself refuses a row that points at another company's row.
- **Which tests prove it** (`test/sales-tools.test.ts`, `test/schema.test.ts`): two companies get different answers from their own rows; a company with no data sees nothing from any other company in all ten questions, the schema counts and the comparison; an order item pointing at another company's order or product is refused by the foreign keys.

## Files

- `src/db.ts`: the Neon connection (`withDb`, `createClient` with its error listener).
- `src/migrations.ts`: the migration runner; `scripts/migrate.ts` runs it from the command line.
- `src/server.ts`: the MCP server and its four tools.
- `src/business-questions.ts`, `src/schema-description.ts`, `src/compare-designs.ts`: the fixed SQL behind the three sales tools.
- `src/demo-seed.ts` and `scripts/seed-org.ts`: copy the demo company's data into my company.
- `db/migrations/0001` to `0005`: the flat sheet, 1NF, 2NF, 3NF, and the company key plus table descriptions.
- `db/anomalies.sql`: the update, insert and delete anomaly queries (every change rolled back).
- `migrations/0001_better_auth.sql`: Better Auth's D1 tables, unchanged from step 04.
- `test/`: 85 tests in the Workers runtime, against a fresh local Postgres.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up                  # once: local Postgres 18 for the tests (pnpm db:test:start after a reboot)
pnpm test                        # 85 tests, each run on its own throwaway database
pnpm typecheck
pnpm db:migrate                  # apply db/migrations to the dev branch (DATABASE_URL in .dev.vars)
pnpm db:migrate --url-env STEP05_DATABASE_URL   # apply them to the step-05 branch
pnpm dev                         # local server at http://localhost:8787/mcp
pnpm run deploy
```

Secrets: `wrangler secret put DATABASE_URL` (the step-05 branch) and `wrangler secret put BETTER_AUTH_SECRET`. Locally, copy `.dev.vars.example` to `.dev.vars`.

To see the sample data in your own account, sign in to the deployed server once (sign-up creates your company), then:

```bash
pnpm db:seed:org --email <your sign-in email> --remote --url-env STEP05_DATABASE_URL
```

It copies the demo company's data, including the flat sheet, into every company you belong to, with new ids. It is safe to run twice.

## Screenshots

Claude (Claude Desktop, signed in as my step 05 account):

- `claude.png`: Claude explaining the schema with `describe_schema`: the five tables, what each holds, row counts for my company, and every primary key starting with `org_id`.
- `claude-2.png`: monthly revenue for 2025 from `answer_business_question` (`monthly_revenue`): twelve months adding up to PKR 5,382,260, best month December at PKR 494,440.
- `claude-3.png`: top 5 customers by revenue with their cities (`top_customers`), led by Peshawar Traders.
- `claude-4.png`: products sold at more than one price (`price_changes`): Cooking Oil 1L at 620 and 680, and why old orders keep the price they were sold at.
- `claude-5.png`: why the old spreadsheet showed Al-Noor Mart in two cities (`compare_designs`, `customer_cities`): the update anomaly in the flat sheet against one city in the `customers` table.

ChatGPT (the Codex app, my ChatGPT client, with the tool calls expanded):

- `chatgpt.png`: the schema question calling `describe_schema`, with the tool's text and JSON output.
- `chatgpt-1.2.png`: ChatGPT's explanation of the five tables, their primary keys and foreign-key links.
- `chatgpt-2.1.png` and `chatgpt-2.2.png`: monthly revenue for 2025 (`monthly_revenue`), with December as the best month.
- `chatgpt-3.png`: top 5 customers by revenue and their cities (`top_customers`).
- `chatgpt-4.png`: Cooking Oil 1L sold at two prices (`price_changes`), and why older orders keep their original price.
- `chatgpt-5.png`: the two-cities comparison (`compare_designs`, `customer_cities`) naming the update anomaly.
- `chatgpt-signin.png`: our "Allow access?" page when connecting ChatGPT to the step 05 server.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** Normalization is about keeping each fact in exactly one place. Once Al-Noor Mart's city lived only in `customers`, it simply couldn't disagree with itself any more. I also learned why `unit_price` stays on every order line on purpose, and why the company id belongs in every key, so the database itself stops one company's rows pointing at another's.
**Hard:** Understanding at the start what the step was really asking for, and then a moment after deploying when Claude said my company had no orders. The tool was right: my new account's company was empty because I hadn't run the seed yet. Following the README one prompt at a time and seeding my company fixed both.
**Next on my own:** Row-level security in Postgres and connecting through Hyperdrive, which step 06 adds. I will read the Neon docs on row-level security (neon.com/docs) and the Hyperdrive docs on developers.cloudflare.com before starting it.
