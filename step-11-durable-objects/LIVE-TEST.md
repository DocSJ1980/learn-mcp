# Step 11 live test: draft orders and the rate limit

Server: `https://learn-mcp-step-11.docsj1980.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, which starts empty and offers sample data the first time you ask about it.

## 1. Connect

Add the server as a custom connector in Claude (web or Desktop) and in ChatGPT (or the Codex
app). Choose **Create an account instead**, then **Allow**. Use a different email in each client,
so each is its own company. Use a normal chat, not Claude's Code tab.

## 2. Load the sample data

Ask `Show me my latest orders.` The assistant says there is no data yet and asks whether to load
sample data. Answer `Yes, load it.`

## 3. Build a draft over several messages

Send these one at a time:

1. `Start a draft order for Al-Noor Mart.`
2. `Add 5 Basmati Rice 5kg.`
3. `Also add 2 Cooking Oil 1L and 3 more of the rice.`
4. `Show me the draft.` (8 rice and 2 oil, not recorded yet)
5. `Submit it.` (one new SO-number, and the draft is gone)

## 4. Trigger the rate limit

`Test the rate limit: call clear_draft 30 times, one call after another, with no commentary between calls. Don't stop until a call returns an error, then tell me exactly what it said.`

Clearing an empty draft changes nothing, so this is safe. Call 21 within a minute is refused with
`RATE_LIMITED` and the number of seconds to wait. A client that runs calls slower than one every
3 seconds never has 20 in one minute; if so, ask for the calls all at once, or for 60 of them.
The limit itself is proved with 30 truly simultaneous calls in `test/user-state.test.ts`.

## 5. See the Durable Object in the dashboard

Open https://dash.cloudflare.com/7ddbe26e629103a28f44d44f9d82da48/workers/durable-objects and choose
`learn-mcp-step-11_UserState`. The Metrics tab shows requests and stored data;
**Data Studio** opens one object by name, `org:<orgId>:user:<userId>`.

## 6. Checks per client

- [ ] The draft grew across messages and survived between them
- [ ] Submitting recorded one order and cleared the draft
- [ ] The 21st write within a minute was refused, with a time to retry
