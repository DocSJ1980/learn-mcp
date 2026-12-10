# Step 15: Events — notes

**Live MCP URL:** https://learn-mcp-step-15.jennieaussie135-cad.workers.dev/mcp

**Defence video:** I will record it later.

**Done when:** Saving an order tells the people who asked to hear about it, without them asking
again and again. So does the month's sales passing the company's target. The event is saved in the
same transaction as the order and goes out through a queue, so a slow receiver never slows
`create_order`. One company never hears about another's orders. A client without the Events
extension can still read the same events with a tool.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an
account and say yes when you're offered sample data. Then ask
`Record an order for Peshawar Traders: 60 Desi Ghee 1kg.` and `What's new in my company?`.
[LIVE-TEST.md](LIVE-TEST.md) has the prompts and what to expect in each app.

## What I built

Until now the model only found out about a new order when someone asked. Events (the MCP extension
`io.modelcontextprotocol/events`) let the server tell the client when something happens. As in the
last steps, the README's prompts did the heavy lifting. I took them one at a time with Claude, read
the plan in [EVENTS.md](EVENTS.md) before any code went in, and tested both apps myself.

- **Two events.**
  - **`order.created`** carries the order ID, the date, the customer's ID and name, the units and
    the total. It carries no email, phone or address. If you want more, you call a tool.
  - **`sales.threshold_reached`** carries the month, the month's total, the target and the order
    that crossed it. It fires once a month. The target is a new company setting,
    `monthly_sales_target`. It is PKR 100,000 by default, so a new account can see it fire, and an
    admin changes it with `update_company_settings` (0 turns it off).
- **The transactional outbox.** `create_order` and `submit_draft` write the event into a new
  `event_outbox` table in the same transaction as the order. If the order is rolled back, there is
  no event. If the order is saved, the event is saved with it.
- **A queue after the commit.** Only after the commit does the tool put one small message on the
  `learn-mcp-step-15-events` queue. The consumer reads the company's unpublished events and hands
  them out. If that send fails, the event is still in the outbox, and a cron job every 10 minutes
  picks it up.
- **Three ways to get events.**
  - **Webhook** (what ChatGPT uses): `events/subscribe` with an https URL and a secret. The server
    checks the URL first and makes the receiver answer a challenge. After that it POSTs each event,
    signed the Standard Webhooks way.
  - **Poll:** `events/poll` with a cursor.
  - **`list_recent_events`:** a plain read-only tool for Claude, which doesn't support Events yet.
  - Push (`events/stream`) is not offered. It needs one open request per subscription, which
    doesn't fit a stateless Worker. The server answers it with `Unsupported`.
- **From an event to a task or a widget.** Every event names a next step. After `order.created`
  it is `list_orders`, which shows the orders table. After `sales.threshold_reached` it is
  `generate_sales_report` for that month (the step 14 task) or `get_sales_summary` (the chart).

## Choices I made

### Where subscriptions live: in each user's Durable Object

The prompt asked me to choose between each user's `UserState` object and one object per company. I
kept them per user, in `UserState` (`org:<orgId>:user:<userId>`), next to the draft order and the
rate limit.

- **What it costs:** an event is company-wide, so the consumer has to find everyone subscribed. It
  lists the company's members from D1 and calls each member's object, one call per member per
  batch. That is fine for a distributor's team of a few tens of people.
- **What it gives:** that same member list is the check at delivery time. A person removed from
  the company is not on it, so their object is never called, even if their subscription is still
  live.
- **Against one object per company:** it would hold every member's webhook URLs and secrets in one
  place, and it would have to do the membership check itself anyway.

### Other choices

- **Duplicates.** Every event has an ID (`evt_` and 32 hex digits). Each subscription remembers
  the IDs it already delivered and skips a copy. So when the queue delivers a message twice, or a
  failed webhook is retried, each receiver gets the event only once. A retry reuses the same
  `webhook-id`.
- **The last threshold sent.** Each user's object also remembers the last
  `sales.threshold_reached` it sent (month and target), so the same month isn't announced twice.
- **Checking webhook URLs myself.** I don't rely on Cloudflare for this.
  - Only https, the default port, and no user name or password in the URL.
  - The host is looked up (DNS over HTTPS), and every address it resolves to must be a normal
    public one: not loopback, private, link-local, carrier NAT, documentation or multicast. The
    same goes for an IP typed straight into the URL.
  - The check runs when someone subscribes and again before every POST.
  - Redirects are never followed, and the timeout is 5 seconds.
  - One risk is left: Workers can't pin the IP they checked, so a DNS answer that changes in
    between (DNS rebinding) is still possible. Cloudflare's own block is the second line there.
- **Leases.** A webhook subscription lasts 24 hours unless the client asks for less, and 7 days
  at most. The client renews it by subscribing again. An alarm on the object clears subscriptions
  that have run out.
- **Bulk imports send no events.** They load past orders, and a 1,000-row import would flood
  every subscriber.

## Tenant isolation

- The company and user come only from the verified token. No event method or tool takes them as
  input, and subscription arguments are strict (an `org_id` argument is refused).
- The outbox has the same row-level security as every business table. `events/poll`,
  `list_recent_events` and the consumer all read it inside the company's own transaction. A cursor
  from another company finds nothing.
- Every queue message carries the tenant envelope. Delivery goes only to people who are members of
  that company in D1 right now, through objects named from that company.
- Tested in `test/events.test.ts`:
  - "never sends one company's events to another company's subscribers";
  - "gives another company nothing through events/poll or list_recent_events, even with A's cursor";
  - "delivers nothing to a member removed after they subscribed";
  - "ignores a duplicate delivery: the same event to the same subscription is POSTed once".
- The step 7 cross-tenant suite and the role check also cover the new tool and table.

## Client support

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 9
December 2026) has no Events entry for Claude (web, Desktop or Code). For ChatGPT it lists webhook
delivery only. What I saw:

- **Claude (Claude Desktop):** no Events support, as the matrix says, so Claude never subscribes.
  The rest of the server works as before. I created a new account, loaded the sample data and
  recorded two orders for Peshawar Traders (2 and then 60 Desi Ghee 1kg). When I asked "Has the
  monthly target been reached?", Claude called `list_recent_events`, found
  `sales.threshold_reached` for SO-1305 (PKR 130,200 against PKR 100,000), and on "Yes, build that
  report" it started the step 14 report task for December 2026.
- **ChatGPT on the web (Free plan, ordinary chat):** it saw the `order.created` event type but
  said it "couldn't establish a live event subscription". OpenAI only runs event subscriptions in a
  Work chat, so the server never got an `events/subscribe` call. It offered periodic checks instead.
- **Codex desktop (ChatGPT account, enterprise company):** asked to subscribe, it set up a scheduled
  task that checks every 2 minutes and calls `list_recent_events`. After I recorded SO-1305 there,
  the next check reported both events: the new order and the target reached at PKR 130,200. The
  check after that said nothing new, so the cursor worked and nothing came twice. Then "build the
  sales report for 2026" ran the report task. So in practice both clients got the events through
  the fallback tool, and the webhook path is proved by the tests, not by a live client.

## Files

- **New:**
  - `src/events.ts`: the two events, their schemas, the outbox and the reads.
  - `src/events-extension.ts`: `events/list`, `events/poll`, `events/subscribe`,
    `events/unsubscribe` and `events/stream`.
  - `src/event-delivery.ts`: the queue consumer and the sweeper.
  - `src/webhooks.ts`: the URL checks and the signing.
- **Changed:**
  - `src/user-state.ts`: subscriptions, delivery, dedupe, and an alarm that also handles leases.
  - `src/server.ts`: the events written with each order, and `list_recent_events`.
  - `src/settings.ts`: `monthly_sales_target`.
  - `src/index.ts`: the events queue and the cron.
- **Database:** `db/migrations/0020_event_outbox.sql`.
- **Tests:** `test/events.test.ts`.
- **Docs:** `EVENTS.md` (the plan) and `LIVE-TEST.md`.
- **CI:** `.github/workflows/step-15.yml`, at the repo root.

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 596 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP15_DATABASE_URL for production
pnpm run deploy              # also sets up the events queue consumer and the 10-minute cron
```

## Screenshots

- `claude.png`: sign-up for a new shared-plan company, consent, sample data, the two orders,
  Claude reading `sales.threshold_reached` through `list_recent_events`, and the report task it
  led to.
- `chatgpt.png`: sign-up for a new enterprise company, ChatGPT on the web unable to subscribe, then
  Codex's scheduled check picking up `order.created` and `sales.threshold_reached`, and the 2026
  report task.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** An event is just a small, safe note that something changed. The hard part is making
sure it goes out exactly when the change really happened: the outbox gets that by saving the event
in the same transaction as the order.
**Hard:** Picking where subscriptions live. Per user meant the consumer had to find everyone in the
company, and I got past it by noticing that the member list I needed for that is also the check
that keeps removed people from getting events.
**Next on my own:** Step 16's security hardening, starting with the webhook URL checks I wrote
here, to see what else a hostile client could try.
