# Bulk order imports with Cloudflare Queues (step 12)

The plan from prompt 2, kept up to date as the step is built.

## Queues in plain words

- **Producer.** Code that puts a message on a queue. Here, the `bulk_import_orders` tool: it checks the CSV, writes one `imports` row, sends the rows as messages and answers at once with an import ID.
- **Consumer.** Code that takes messages off the queue later. Here, the `queue()` handler in the **same Worker** that serves `/mcp`. It runs outside any tool call, so the chat keeps answering while it works.
- **Batching.** The consumer is handed several messages at once (up to `max_batch_size`, or whatever has arrived after `max_batch_timeout` seconds). Fewer invocations, fewer database round trips.
- **At-least-once delivery.** Every message is delivered, but a message can be delivered **more than once**: a consumer can finish the write and then fail before the message is acknowledged. So every write must be idempotent. Running the same message twice must leave the database exactly as running it once.
- **Retries.** A message the consumer calls `retry()` on, or a whole batch whose handler throws, is delivered again, up to `max_retries` times, after `retry_delay` seconds.
- **Dead-letter queue (DLQ).** After the last retry, the message moves to another queue instead of being lost. A DLQ with no consumer keeps messages for four days and then deletes them; on the Workers Free plan, retention is 24 hours. So the DLQ here has its own consumer that closes out what is in it.

Free plan: Queues are included, with **10,000 operations a day** (each message costs a write, a read and a delete) and 24-hour retention. One message carries up to 50 rows, so a 2,000-row import is 40 messages, about 120 operations.

## The tools

| Tool | Who | What it does |
| --- | --- | --- |
| `bulk_import_orders` | admins | Takes CSV text, checks the header, size and row count, writes an `imports` row, sends the rows to the queue in messages of up to 50 rows, and returns the import ID straight away. |
| `get_import_status` | anyone in the company | Rows done, rows failed with reasons (summarized when there are many) and whether the import has finished, for this company's imports only. |

**Why admins only.** Loading years of orders is a company-wide change, not one sale, and the run-time re-check then has a real job: a demoted admin's import stops at the next batch, just like a removed one.

## The CSV

```
order_ref,order_date,customer,product_code,quantity,unit_price
INV-2024-0001,2024-03-02,Peshawar Traders,SR-1001,10,1800
INV-2024-0001,2024-03-02,Peshawar Traders,SR-1004,5,
```

- One row is one order line. Rows with the same `order_ref` make one order.
- `customer` is the customer's name and `product_code` the product's code (SKU), as in the client's old system. Both must already exist in the company.
- `unit_price` is optional. If it is blank, the product's current list price is used. Historical orders keep the price they were sold at.
- `order_ref` becomes the order id. `SO-<number>` refs are refused, because those are the numbers this server gives to new orders.
- Limits: 200 KB of text and 2,000 rows per call (the CSV passes through the model's context), and at most 20 lines per order, as in `create_order`.

## The queue and its dead-letter queue

- `learn-mcp-step-12-order-imports`, with this Worker as producer (binding `ORDER_IMPORTS`) and consumer.
- `learn-mcp-step-12-order-imports-dlq`, with this Worker as its consumer.
- The step number is in both names. A queue has one consumer, so a later step that copied this config with the same names would take this step's messages.

## The message

```ts
{
  tenant: { orgId, userId, requestId },  // the step 7 tenant envelope, from the verified token
  importId: "…uuid…",
  batch: 3,                               // 1-based, of batches_total
  rows: [{ row: 101, order_ref, order_date, customer, product_code, quantity, unit_price }]
}
```

All the rows of one order travel in the same message, so an order is never split across two messages. A message is cut before it would pass 50 rows.

## How the consumer stays idempotent

- `import_rows` has one row per CSV row, keyed `(org_id, import_id, row_no)`. It is written in the **same transaction** as the order it creates. If the transaction commits and the message is delivered again, the rows are already there, so the consumer skips them. If it rolls back, nothing was written, so the retry starts clean.
- `import_batches` has one row per message, keyed `(org_id, import_id, batch_no)`, and is inserted `ON CONFLICT DO NOTHING`. The import is finished when every batch has a row. Counts are always counted from these tables, never kept as `+1` counters, which a repeated message would add to twice.
- Each order is written inside a savepoint. A bad order fails on its own, and the rest of the message still commits.

## Errors: retry or not

| What happened | What the consumer does |
| --- | --- |
| A row is wrong (unknown customer or product, bad date, an order ref already used) | Records the row as failed, with the reason. No retry: the same row would fail again. |
| The user was removed from the company, or is no longer an admin | Marks the import **refused**, with the reason, and records the message's rows as refused. No retry. Later messages are refused the same way. |
| The import belongs to another company, or the message has no valid envelope | Writes nothing and logs it. No retry. |
| Neon didn't answer, or another unexpected error | `retry()` with a delay. After `max_retries`, the message goes to the DLQ. |
| A message reaches the DLQ | The DLQ consumer records each of its rows that isn't already done as failed ("could not be processed after 3 tries") and closes its batch, so the import still finishes. |

## Tenant isolation

- The company and user come only from the message's envelope, which the tool built from the verified token. No CSV column can name a company.
- Before writing, the consumer re-reads membership and role in D1 (`resolveEnvelope`), checks that the import belongs to that company, and writes through the tenant router, so row-level security applies.
- `imports`, `import_batches` and `import_rows` carry `org_id`, with row-level security forced.
