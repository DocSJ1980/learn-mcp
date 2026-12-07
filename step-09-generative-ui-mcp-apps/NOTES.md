# Step 09: Generative UI with MCP Apps — notes

**Live MCP URL:** https://learn-mcp-step-09.docsj1980.workers.dev/mcp

**Done when:** A sales question in Claude or ChatGPT opens the right screen in the chat: an orders table to browse orders, a sales chart for trends, an order form to record a sale. Each screen shows only the signed-in company's data, calls tools back through the host, follows the host's theme, and the same tools still answer in plain text where no screen is shown.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account (in Claude, and another in ChatGPT), and the new company is seeded with sample sales data at sign-up. Use a normal chat, not Claude's Code tab. [LIVE-TEST.md](LIVE-TEST.md) has the prompts, the screen each one should show, a checklist per client and the behaviour we found while testing.

## What I built

Stockroom's customers' staff found long text tables hard to read in a chat, so in this step my server gives its sales tools real screens. The step's README prompts did the heavy lifting: I worked through them one by one with Claude, read each plan before it was built, tested every screen live in Claude and ChatGPT, and sent back what didn't behave as expected until it did.

- **Three React widgets** (`widgets/`), each served as a `ui://stockroom/*.html` resource with the MCP Apps mime type, using only the standard `@modelcontextprotocol/ext-apps` APIs (nothing Claude-only or ChatGPT-only):
  - **Orders table** on `list_orders`: one page of orders with Previous and Next page, which call `list_orders` back through the host with the same filters and the cursor.
  - **Sales chart** on `get_sales_summary`: an SVG bar chart (no chart library) by month, product or customer, with buttons that call the tool back for another grouping and quietly update the model's context.
  - **Order form** on a new read-only tool, `open_order_form`: the company's customers and products with catalog prices. **Record order** calls `create_order` from inside the widget, so the server still sets the order number and prices in one transaction.
- **A widget build** (`pnpm build:widgets`, `scripts/build-widgets.ts`): esbuild bundles each widget with React and the ext-apps runtime into one self-contained page (no CDN, which the sandbox would block). A small plugin drops Zod's 40-odd translations, which took each page from 878 KB to 622 KB.
- **One schema for both sides** (`src/sales-schemas.ts`): the tools' result schemas moved into a file with only Zod in it, so the server and the widgets check the same shapes.
- **A local test host** (`pnpm widgets:host`, `widgets/test-host/`): a page that loads each widget in a sandboxed iframe through the standard `AppBridge`, feeds it sample results and logs every message it sends. I used it to check every state (data, empty, error, dark theme, call-backs) before trying a client, as the book's field guide F1 suggests.
- **A lookup that shows no screen** (`look_up_ids`): names or product codes to ids for `create_order` and the order filters.
- **Clearer demo banners** on the sign-up and consent pages (`src/pages.ts`), so a new user notices their demo company instead of skimming past grey text.
- **CI** (`.github/workflows/step-09.yml`): the widget build, the type check and all 438 tests, including step 8's retrieval question set.

## Choices I made

- **Fixed screens the model picks** (book lesson 20.10). The model chooses one of three fixed screens and fills it with data; it never writes its own HTML. Step 19 will compose screens from approved parts.
- **The text answer depends on the client.** Every request carries the client's capabilities. When the client says it renders MCP Apps, `list_orders` and `get_sales_summary` send the model a short note ("the table is on screen, don't list the orders again") while the widget gets every row. Otherwise the model gets every row as text, as before. Both carry the same structured data, and a test checks that.
- **No chat message after Record order.** At first the form posted "I recorded order SO-…" into the chat. Claude puts a widget's chat message in the user's message box under a caution banner, which looked as if sending it would create the order. Now the form tells the model quietly with `updateModelContext`, and only where the host supports it.
- **`look_up_ids` instead of the chart for ids.** Before this step the model found ids with `get_sales_summary`. Once that tool drew a chart, "record 5 Basmati Rice for Al-Noor Mart" put a chart in the chat first, and my short chart note had dropped the ids. A plain lookup fixed both.
- **The demo company is created once, at sign-up.** Since step 7 every new account on this demo server gets its own company, named after the email, with sample orders, customers, products and policies copied in by the provisioner role. Judges can test with a fresh email and no scripts. Signing in again or reconnecting reuses that company: it asks for Allow again because it is a new OAuth grant, and the consent banner now says "Connecting to your demo company" instead of "ready" once the company is more than 15 minutes old.
- **Next: seeding demo data on request.** Today the sample data comes only with a demo sign-up. I plan to let any company admin load (and later clear) the demo data themselves, for example with a confirmed `load_demo_data` tool, so a real company can try the screens on sample data without a new account, and a non-demo deployment can switch it on per company.
- **New accounts for this step.** My first Cloudflare account had used 9 of the free plan's 10 Hyperdrive configs (steps 6 to 8), and step 9 needs 4, so step 9 lives in a new Cloudflare account (pinned with `account_id` in `wrangler.jsonc`) and a new Neon account. Steps 1 to 8 stay live where they were.

## Tenant isolation

- The company comes only from the verified token, as in step 7. No tool or widget takes a company or user id, and every input schema is strict.
- **Widgets hold no data.** The `ui://` pages are the same for every company; the data arrives only in tool results.
- **Every call a widget makes is an ordinary tool call** through the host to `/mcp` with the user's token, so the server re-checks the company and membership and row-level security applies, exactly as when the model calls the tool.
- **Tests that prove it:**
  - `test/widgets.test.ts`: `open_order_form` and `look_up_ids` show another company none of the demo company's customers or products; an `org_id` argument is refused; the widget pages carry no company id and load nothing from outside.
  - `test/tenancy/cross-tenant.test.ts`: `open_order_form` and `look_up_ids` join the list of reads that must never return the other company's markers, and the only resources listed are the widget pages, identical for both companies.
- **Live:** the Claude user (Stockroom) and the ChatGPT user (Bigretail) each saw only their own company's orders, chart and form. An order recorded in one never appeared in the other's table.

## Files

- `widgets/` (`orders-table.tsx`, `sales-chart.tsx`, `order-form.tsx`, `shared.tsx`, `styles.css`, `tsconfig.json`, `test-host/`)
- `src/widgets.ts` (the `ui://` resources and the client check), `src/sales-schemas.ts`, `src/order-form.ts`, `src/look-up-ids.ts`
- `scripts/build-widgets.ts`, `scripts/widget-host.ts`
- `test/widgets.test.ts`
- `LIVE-TEST.md` (judge walkthrough and known behaviour)
- `.github/workflows/step-09.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck               # builds the widgets, then checks the Worker and the widgets
pnpm test                    # 438 tests
pnpm widgets:host            # the widgets with sample results at http://127.0.0.1:8790
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP09_DATABASE_URL for production
pnpm embed                   # sample policies and product descriptions (needs WORKERS_AI_API_TOKEN)
pnpm run deploy              # builds the widgets, then deploys
```

## Screenshots

In earlier steps I saved several files per client (`claude.png`, `claude-2.png`, `claude-3.png` and so on). From this step on there is one image per client: `claude.png` and `chatgpt.png` are each a grid of all my screenshots for that client at full size, three to a row, read left to right and top to bottom. I made them with a small script kept outside this repo.

**`claude.png`** (Claude Desktop, as alice@stockroom.test, company "Stockroom", shared plan):

1. Row 1, left: the sign-in page with the amber **Demo server** banner, "New here? You get a ready-made demo company", and the plan choice.
2. Row 1, middle: our "Allow access?" page with the banner "Your demo company is ready: Stockroom".
3. Row 1, right: Claude Desktop's "One last check" before it opens the connection.
4. Row 2, left: "Show me the orders from December 2025, 5 per page" opens the **orders table** (1 to 5 of 29, Next page), and Claude answers in two sentences instead of repeating the rows. Then "Chart our sales by month for 2025" starts the chart.
5. Row 2, middle: the **sales chart** by month (Jan to Dec 2025, PKR 5,382,260 in all) with a short reading of it, then "I want to record a new order" opens the **order form**.
6. Row 2, right: the form after **Record order** ("Order SO-1308 recorded"), "Who was our best customer last year?" answered in words (Peshawar Traders), and "Record 5 Basmati Rice 5kg for Al-Noor Mart" recorded as SO-1309 for PKR 9,250 with no screen.

**`chatgpt.png`** (ChatGPT, as a second user, company "Bigretail"):

1. Row 1, left: our "Allow access?" page for ChatGPT with the banner "Your demo company is ready: Bigretail".
2. Row 1, middle: the **orders table** for December 2025, 5 per page, on its second page after Next page.
3. Row 1, right: the **sales chart** by month for 2025 with ChatGPT's key observations.
4. Row 2, left: "I want to record a new order" opens the **order form**.
5. Row 2, middle: the form after **Record order** ("Order SO-1304 recorded"), then "Who was our best customer last year?".
6. Row 2, right: the best customers in words, then "Record 5 Basmati Rice 5kg for Al-Noor Mart" saved as SO-1305 with no screen.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** A widget is only half the answer. The model still reads the tool's text, so the server has to decide what the model sees and what only the screen sees, and the same widget behaves differently in Claude's chat, Claude's Code tab and ChatGPT.
**Hard:** Things that only showed up in real clients: Claude repeating the table below the widget, the form's message landing in my message box as if sending it would place the order, and the id lookup drawing a chart. The server log and one change at a time got me past each, starting with checking whether the client really told the server it renders screens.
**Next on my own:** Skills over MCP for step 10. I will read the Skills over MCP extension and its client support status before starting, and look at how per-company skills should be listed and cached.
