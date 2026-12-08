# Step 12 live test: bulk order imports in the background

Server: `https://learn-mcp-step-12.jennieaussie135-cad.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, which starts empty and offers sample data the first time you ask about it. The
sample customers and products are the ones the CSV below refers to.

## 1. Connect

Add the server as a custom connector in Claude (web or Desktop) and in ChatGPT (or the Codex
app). Choose **Create an account instead**, then **Allow**. Use a different email in each client,
so each is its own company. Use a normal chat, not Claude's Code tab.

## 2. Load the sample data

Ask `Show me my latest orders.` The assistant says there is no data yet and asks whether to load
sample data. Answer `Yes, load it.`

## 3. Start an import

Attach [`samples/orders-2024.csv`](samples/orders-2024.csv) (or paste its text) and send:

`Import these past orders with bulk_import_orders. Pass the file's text exactly as it is, then tell me the import id and stop. Don't wait for it to finish.`

The reply comes at once with an import id: 65 rows, 34 orders, in 2 batches.

## 4. Check on it

`Check the status of that import.` Repeat it after a few seconds if it is still running.

When it has finished, the status shows **60 rows imported, 5 failed**, each with its reason:

| Row | Problem |
| --- | --- |
| 7 | Unknown customer: `Lahore Fresh Stores` (the real name is Lahore Fresh Store) |
| 16 | Unknown product: `SR-1099` |
| 25 | Bad date: `2024-02-30` |
| 34 | Bad quantity: `0` |
| 43 | Wrong number of columns (`unit_price` is missing) |

Then ask: `Show me the orders from 2024.` The imported orders (`OLD-2024-…`) are in the table.

## 5. Run it again

`Import the same file again, then check its status when it's done.` Every row now fails with
**Already exists** (or its original problem): an order is never imported twice.

## 6. See the queues in the dashboard

Open https://dash.cloudflare.com/9cad0817f35f6b641a98a44121657c23/workers/queues and choose
`learn-mcp-step-12-order-imports`. **Metrics** shows messages sent, delivered and retried, and the
backlog; **Settings** shows the consumer (this Worker) with its batch size, retries and
dead-letter queue. `learn-mcp-step-12-order-imports-dlq` should stay empty.

## 7. Checks per client

- [ ] The import answered at once with an import id
- [ ] The status showed rows imported, rows failed with reasons, and finished
- [ ] A second import of the same file imported nothing twice
