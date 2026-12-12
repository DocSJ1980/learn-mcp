# Step 15: Events — the plan

The plan for MCP Events (`io.modelcontextprotocol/events`) on the Stockroom sales server, written
before the code. Checked against the extension's spec (ext-events, Beta, for protocol 2026-07-28)
and OpenAI's ChatGPT MCP events page on 9 December 2026.

## How the extension works

- **Discovery.** The server lists `io.modelcontextprotocol/events` under `capabilities.extensions`
  in `server/discover`. The client calls `events/list`, which returns each event type with its
  `delivery` modes, an `inputSchema` (subscription arguments) and a `payloadSchema` (the `data`).
- **An event** (an "occurrence") is `{ eventId, name, timestamp, data, cursor? }`. The `eventId`
  is stable, so a client that receives it twice ignores the copy.
- **Three ways to deliver:**
  - **Poll:** the client calls `events/poll { name, arguments, cursor }` and gets the events after
    its cursor, a new cursor and `nextPollMs`. The server keeps no state for it. A `null` cursor
    means "start from now".
  - **Push:** `events/stream` keeps one HTTP request open per subscription and streams
    `notifications/events/*` over SSE, with heartbeats.
  - **Webhook:** `events/subscribe { name, arguments, delivery: { mode: "webhook", url, secret } }`.
    The server first proves the URL wants the events (a signed `verification` POST whose challenge
    must come back, or a `/.well-known/mcp-webhook-receiver.json` on the receiver), then POSTs
    each event to it, signed the Standard Webhooks way: `webhook-id`, `webhook-timestamp`, and
    `webhook-signature: v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>`. A subscription has a
    lease (`refreshBefore`); the client calls `events/subscribe` again to renew it, and
    `events/unsubscribe` to end it.
- **Client support** ([matrix](https://modelcontextprotocol.io/extensions/client-matrix), 9 December 2026):
  no Events entry for Claude (web, Desktop or Code). ChatGPT: webhook only, used when the user asks
  a chat to subscribe to an event; the event then arrives in that chat.

## What this server offers

| Mode | Offered | Why |
| --- | --- | --- |
| Poll | Yes | Stateless, so any copy of the Worker answers. Reads the outbox. |
| Webhook | Yes | The only mode ChatGPT uses. Needs server-side subscriptions (Durable Objects). |
| Push | No | One open request per subscription doesn't fit a stateless `createMcpHandler` Worker. `events/stream` answers `Unsupported` (-32026). |

Plus **`list_recent_events`**, a plain read-only tool, for every client without the extension
(Claude today).

## The two events

Payloads carry IDs and amounts, never personal data. Customers are businesses; the customer's
name is the one piece of text, and it is treated as data, not instructions.

- **`order.created`**: `{ order_id, order_date, customer_id, customer, units, total, currency: "PKR" }`.
  Argument: `min_total` (optional, PKR), to hear only about large orders.
- **`sales.threshold_reached`**: `{ month: "YYYY-MM", total, threshold, order_id, currency: "PKR" }`.
  Fired once when the month's sales cross the company's `monthly_sales_target`, a new company
  setting (default PKR 100,000, `0` turns it off) that admins change with `update_company_settings`.

## Emitting: the transactional outbox

1. `create_order` and `submit_draft` already run in one Neon transaction. In the **same
   transaction** they insert the event into a new `event_outbox` table (migration 0020), with
   `org_id`, the event ID (`evt_` + 32 hex), name, data, time and the tenant envelope (user and
   request IDs). A rolled-back order leaves no event; a committed order always has one.
2. The month total is summed in that transaction before and after the order. Only an order that
   takes it from below the target to at or above it writes `sales.threshold_reached`, so later
   orders in the month never repeat it. The step 6 numbering lock already serialises a company's
   orders, so two orders can't both "cross".
3. **After the commit**, the tool sends one small message to the queue
   `learn-mcp-step-15-events` with the tenant envelope. `create_order` doesn't wait on delivery,
   and a failed send loses nothing: the row stays unpublished.
4. A **cron every 10 minutes** re-queues any company whose outbox has rows older than 2 minutes
   still unpublished. It runs under the server's own service identity (no person), and its log
   says so.
5. Bulk imports and sample data write no events: they load past orders, and a 1,000-row import
   would flood every subscriber.

## Delivering: the queue consumer

1. Reads the company's unpublished outbox rows (oldest first, up to 50) inside the company's own
   transaction (row-level security), so it can only see that company's events.
2. Lists the company's **current** members from D1. This is the delivery-time permission check:
   a removed member is not in the list, so they get nothing, even with a live subscription.
3. Calls each member's `UserState` Durable Object (`org:<orgId>:user:<userId>`) with the events.
   The object matches them against its webhook subscriptions, skips any event ID it already
   delivered (the dedupe), keeps the threshold it last sent, signs and POSTs.
4. Marks the rows published. If a webhook failed, the message is retried (3 times, 30 s apart);
   already-delivered subscriptions skip the event, so only the failed one is tried again. After
   the retries the dead-letter consumer marks the rows published, with the failure logged.

## Where subscriptions live: per user, not per company

| | Per user (`UserState`, chosen) | Per company (one object per company) |
| --- | --- | --- |
| Fan-out for a company-wide event | The consumer must find every subscribed user: it lists members from D1 and calls each object | One object holds every subscription |
| Removed member | Not in D1's list, so never called | Must be checked inside the object |
| Hot spot | Load spreads across users | One object serialises the whole company |
| Data | Each object holds only that person's URLs and secrets | One object holds every member's secrets |

The per-user design costs one Durable Object call per member per batch, fine for a distributor's
team of tens. The member list from D1 is also the permission check, which a per-company object
would need anyway.

## Webhook safety

- `https` only, port 443 only, no user info in the URL.
- The host is resolved (DNS over HTTPS) and **every** address is checked against the private and
  special-purpose ranges (loopback, RFC 1918, link-local, CGNAT, multicast, `::1`, `fc00::/7`,
  `fe80::/10` and the rest), at subscribe time and again at every delivery. IP literals are
  checked the same way.
- `redirect: "manual"`: a 3xx is a failed delivery, never followed.
- 5-second timeout, body under 256 KiB.
- The secret is the client's (`whsec_` + 24 to 64 bytes) and is never returned or logged.
- Leases: 24 hours by default, 7 days at most; `ttlMs: null` still gets a finite lease.

Residual risk: Workers `fetch` can't pin the checked IP, so DNS rebinding between the check and
the connection is still possible; Cloudflare's own block on private addresses is the second line.

## Tenant isolation

- The company and user always come from the verified token; no event method or tool takes them.
- Outbox reads run in the company's transaction, so row-level security hides other companies.
- Every queue message carries the tenant envelope, and delivery goes only to D1 members of that
  company, through objects named from that company.
- Cursors are opaque; one from another company finds nothing.

## Events, tasks and widgets

- `order.created` → the model opens `list_orders` for that order (the orders table widget).
- `sales.threshold_reached` → the model starts `generate_sales_report` for that month (a task)
  or shows `get_sales_summary` by month (the chart widget).

`list_recent_events` and the event descriptions name these next steps; `LIVE-TEST.md` walks
through the flow.

## Tests

- An order writes `order.created`; a failed order writes nothing; crossing the target writes one
  `sales.threshold_reached`, and the next order doesn't.
- Company B never sees company A's events: in `events/poll`, `list_recent_events` or a webhook.
- A duplicate delivery of the same event to the same subscription POSTs once.
- A removed member gets no delivery.
- The URL checks refuse http, private addresses and redirects; signatures match the Standard
  Webhooks reference.
