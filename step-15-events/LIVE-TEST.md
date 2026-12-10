# Step 15 live test: events

Server: `https://learn-mcp-step-15.jennieaussie135-cad.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, where you are the admin. It starts empty and offers sample data the first time you ask
about it. The company's monthly sales target starts at **PKR 100,000**, so one large order in the
current month is enough to see `sales.threshold_reached`.

**What to expect in each client** ([client matrix](https://modelcontextprotocol.io/extensions/client-matrix), 9 December 2026):

- **Claude** (web and Desktop) has no Events support yet. It reads the same events through the
  fallback tool `list_recent_events`.
- **ChatGPT** supports webhook delivery: in a chat, ask it to subscribe to an event, and the event
  arrives in that chat when it happens. If your ChatGPT doesn't offer that yet, use
  `list_recent_events` there too.

The logs show every step: `pnpm exec wrangler tail learn-mcp-step-15` prints `events_published`,
`event_delivery` (one per webhook POST, with `ok` and the status) and `events_subscribed`.

## 1. Connect and load the sample data

Add the server as a custom connector (Claude) or custom MCP server (ChatGPT, or the Codex app).
Choose **Create an account instead**, then **Allow**. Use a different email in each client, so each
is its own company.

`Show me my latest orders.` The first time, answer `Yes, load it.` when it offers sample data.

## 2. Trigger order.created

`Record an order for Peshawar Traders: 2 Desi Ghee 1kg.`

The assistant finds the IDs with `look_up_ids` and calls `create_order`. The order and its
`order.created` event are saved in one transaction, then published through the events queue.

**Confirm it arrived:**

- **Claude:** `What's new in my company?` or `Did any new orders come in?` →
  `list_recent_events` shows `order.created` with the order ID, customer and total, and the
  suggested next step (show it with `list_orders`). Ask `Show it.` to get the orders table.
- **ChatGPT (webhook):** first `Subscribe to new orders in Stockroom and tell me when one comes in.`
  ChatGPT calls `events/subscribe`; the server verifies ChatGPT's webhook, then POSTs each new
  order to it. Record an order (in this chat or another), and the event appears in the subscribed
  chat.

## 3. Trigger sales.threshold_reached

The target is PKR 100,000 for the month. Record a large order dated today:

`Record an order for Peshawar Traders: 60 Desi Ghee 1kg.`

The order that takes this month's sales past the target writes `sales.threshold_reached` once.
A second large order doesn't repeat it. To try again, an admin changes the target:
`Set the monthly sales target to PKR 300,000.` (0 turns it off.)

**Confirm it arrived:** `Has the monthly target been reached?` → `list_recent_events` shows
`sales.threshold_reached` with the month, the total and the target, and suggests a report.
In ChatGPT, subscribe to it first (`Tell me when the monthly sales target is reached.`).

## 4. From an event to a report task or a widget

After the threshold event, say `Yes, build that report.` The model starts
`generate_sales_report` for that month (the step 14 task, with the TaskStatus screen), or shows
`get_sales_summary` by month (the chart).

## 5. What can't happen

- **Another company:** the second client's company never sees the first one's events, in
  `list_recent_events`, `events/poll` or a webhook (tested in `test/events.test.ts`, "tenant isolation").
- **A copy:** the same event is POSTed to a subscription once, even when the queue delivers it
  again ("ignores a duplicate delivery").
- **A rolled-back order:** writes no event ("writes nothing for an order that is refused").
