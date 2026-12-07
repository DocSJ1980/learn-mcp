# Step 09 live test: widgets in Claude and ChatGPT

Server: `https://learn-mcp-step-09.docsj1980.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, named after its email, with sample sales data, policies and products, so anyone (you,
or a judge) can run this test with a fresh email.

Before any client, the widgets can be checked on their own with sample results:
`pnpm widgets:host`, then open `http://127.0.0.1:8790/?widget=orders-table` (also `sales-chart`
and `order-form`; add `&theme=dark` or `&scenario=empty|error|loading|callback-error`).

## Known behaviour (seen in testing, December 2026)

- **Test in a chat, not the Code tab.** In Claude, use a normal chat (claude.ai or the Chat tab of
  Claude Desktop). In the **Code** tab Claude runs as a coding agent: the widget still renders, but
  Claude usually prints the same rows again as its own markdown table. That is the agent's style,
  not the server: the server log showed the client reported MCP Apps support (`screen: true`) and the
  model got only the short "the table is on screen" note. In a chat, Claude answers in a sentence.
- **The model picks the page size.** list_orders defaults to 20 and allows up to 50, so "the orders
  from December 2025" (29 orders) may come back as one page with **Next page** greyed out. Ask
  "10 at a time" to see paging.
- **Reconnecting asks for Allow again.** That is a new OAuth grant, not a new company: the company is
  created only at sign-up. The consent banner says "Your demo company is ready" within 15 minutes
  of sign-up and "Connecting to your demo company" after that.
- **After Record order.** The order is saved the moment the form shows "Order SO-… recorded". The
  form then tells the model quietly (`updateModelContext`) where the host supports it, and never
  posts a chat message. (An earlier version did: Claude put "I recorded order SO-…" in the message
  box under a caution banner, which looked as if sending it would create the order. It wouldn't
  have; it only told the model.) If an old copy of the form still does this, reconnect, or fully quit
  Claude Desktop, to load the new one.
- **Tool changes need a reconnect**, and Claude Desktop caches widget pages until it is fully quit.

## 1. Connect

| | Claude (web or Desktop) | ChatGPT |
| --- | --- | --- |
| Add the server | Settings → Connectors → Add custom connector, paste the URL | Settings → Plugins (developer mode) → add the server; or the Codex app |
| Sign in | **Create an account instead** (watch for the amber demo banner), then **Allow** on the consent page (the banner names the new company) | Same, with a second email |

If the server was connected before a change to its tools, disconnect and connect again (or
refresh the connector) so the client reads the new tool list. Claude Desktop caches widget pages:
after a redeploy, quit it fully and reopen it.

## 2. Prompts, in each client

| # | Prompt | Expected screen |
| --- | --- | --- |
| 1 | `Show me the orders from December 2025.` | **Orders table** (list_orders). The model picks the page size (default 20, at most 50), so a month with 29 orders may come as one page with Next page disabled; ask for `10 at a time` to see paging. The reply should be a short summary, not the rows again |
| 2 | `Chart our sales by month for 2025.` | **Sales chart** (get_sales_summary), bars Jan to Dec |
| 3 | `I want to record a new order.` | **Order form** (open_order_form) |
| 4 | `Who was our best customer last year?` | No screen: a text answer (answer_business_question) |
| 5 | `Record 5 Basmati Rice 5kg for Al-Noor Mart.` | No screen: look_up_ids finds the ids, then create_order records it (PKR 9,250). No chart, no form |

## 3. Checklist per client (tick both columns)

| Area | Check | Claude | ChatGPT |
| --- | --- | --- | --- |
| Rendering | The table, chart and form appear in the chat, not just text | ☐ | ☐ |
| Rendering | The widget is sized to its content (no big empty box, no cut-off rows) | ☐ | ☐ |
| Theming | Switch the client to dark mode: text stays readable, bars and borders visible | ☐ | ☐ |
| Theming | Fonts and colours look native to the client (host style variables) | ☐ | ☐ |
| Call-back | Table: **Next page** loads orders 21 to 40; **Previous** goes back | ☐ | ☐ |
| Call-back | Chart: **By product** / **By customer** redraw; then ask "why is the top one so high?" and the model knows which chart you mean | ☐ | ☐ |
| Call-back | Form: pick a customer and two products, **Record order**: the saved order shows and nothing appears in your message box; then ask "what was the last order I recorded?" | ☐ | ☐ |
| Call-back | After recording, ask "list my latest orders": the new order is first, and the model did **not** record it a second time | ☐ | ☐ |
| Errors | Form: put the same product on two lines: Record is disabled with a clear message | ☐ | ☐ |
| Errors | Ask `Show orders from 2030.`: the table says no orders match (empty state) | ☐ | ☐ |
| Fallback | The text answer is still there under or beside each widget | ☐ | ☐ |
| Tenant isolation | The second account's widgets show only its own company (different company name on the consent page; an order recorded in one company never appears in the other's table) | ☐ | ☐ |

## 4. Differences to note between clients

Write down what you see in `NOTES.md`; these are the places hosts are known to differ, not results:

- **Telling the model after Record order.** The form uses `updateModelContext` where the host offers
  it; a host without it isn't told, and the model finds the order with list_orders.
- **Quiet context updates.** The chart's switch tells the model with `updateModelContext`. A host
  that doesn't support it simply won't know about the switch; nothing breaks.
- **Theme.** Each host sends its own style variables; a host that sends none gets the widgets'
  own light and dark fallbacks.
- **Where the widget sits** (inline in the reply, a card under it) and whether it can go fullscreen.
- **Tool list refresh.** Whether the client needs a reconnect to see `open_order_form`.

## 5. Screenshots for the submission

Save your shots in `screenshots/`, then run the grid script from `~/projects/temp-scripts` to build:

| File | Shows |
| --- | --- |
| `claude.png` | A widget rendering in Claude (the orders table or sales chart, ideally also the form after Record) |
| `chatgpt.png` | A widget rendering in ChatGPT (in the Codex app, expand the "Worked for…" rows so the tool calls show) |

Crop out anything private (your email, other chats).

## 6. Operator checks (need this folder's `.env`)

```bash
pnpm test                    # 438 tests, including the widget and cross-tenant suites
pnpm eval:retrieval          # step 8's question set, still found 10/10, abstained 2/2
pnpm exec wrangler tail learn-mcp-step-09 --format pretty
```
