# Step 08 live test: search by meaning that cites or abstains

Server: `https://learn-mcp-step-08.iffybutt1990.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its
own company, named after its email, with sample sales data, the sample sales policies of
the plan picked at sign-up (already embedded) and searchable product descriptions. Anyone
(you, or a judge) can run the whole test with two email addresses.

| | User 1 | User 2 |
| --- | --- | --- |
| Signs up in | Claude | ChatGPT |
| Plan on the sign-up page | **Shared** (the default) | **Enterprise: own database** |
| Its sample discount rule | up to **15%** without approval; a new customer's first order at most **10%** | up to **10%** without approval; a new customer's first order gets **no discount** |

Use two different email domains (for example `alice@stockroom.test` and `bob@bigretail.test`),
so the two company names differ.

## 1. Connect

1. **Claude** (Settings → Connectors → Add custom connector): add the URL above, connect,
   click **Create an account instead**, keep **Shared**, sign up as User 1, then **Allow**.
2. **ChatGPT** (Settings → Plugins (developer mode) → add the server; or the Codex app): same
   URL, create User 2 and pick **Enterprise: own database**.

## 2. Ask, as each user (the same four prompts in both clients)

1. **A policy question in your own words** (cites the rule):
   `Can I give a brand-new customer 20% off their first order? Check our sales policies and cite the rule.`
   - User 1 (shared): no; at most 10% on a first order, citing **Discounts, line 4**.
   - User 2 (enterprise): no; a first order gets no discount, citing **Discounts, line 4**.
2. **A question the policies don't answer** (abstains):
   `What does our policy say about staff annual leave?`
   - Both: the search abstains, and the answer says the policies don't cover it (ask your manager).
3. **A product search by meaning, and by code:**
   `What do we sell for washing clothes?` then `Do we stock SR-1013?`
   - Laundry Powder 1kg (SR-1011) by meaning; Saffron 1g (SR-1013) by its code.
4. **The same question, each company's own rule:**
   `How much discount can a sales rep give without approval?`
   - User 1: up to 15% (**Discounts, line 1**). User 2: up to 10% (**Discounts, line 1**).

Optional, as an admin (both users are their company's admin):
`Add this policy as document "delivery": # Delivery / 1. Orders placed before noon ship the same day.`
then `When does an order placed in the morning ship?` cites **Delivery, line 1** for that
company only; the other user's search never shows it.

## 3. Screenshots to save in this folder (crop out anything private)

| File | Shows |
| --- | --- |
| `claude.png` | Prompt 1 in Claude: the answer citing Discounts, line 4, with the `search_sales_policy` call expanded |
| `claude-2.png` | Prompt 2 in Claude: the abstention ("the policies don't cover it") |
| `chatgpt.png` | Prompt 1 in ChatGPT: the enterprise rule cited (no discount on a first order) |
| `chatgpt-2.png` | Prompt 2 in ChatGPT: the abstention |
| `claude-3.png` (optional) | Prompt 3 (find_products by meaning and by code) |
| `chatgpt-3.png` (optional) | Prompt 4 in ChatGPT: 10%, beside Claude's 15% in `claude-3.png` or a fourth Claude shot |

In the Codex app, expand the "Worked for…" rows so the tool calls show.

## 4. Operator checks (need this folder's `.env`)

```bash
pnpm eval:retrieval            # question set with bge-m3: found 10/10, abstained 2/2 at 0.50
pnpm eval:product-codes        # meaning vs words vs hybrid for product codes
pnpm explain:search            # the search plan, the HNSW index path and storage
pnpm exec wrangler tail learn-mcp-step-08 --format pretty
```
