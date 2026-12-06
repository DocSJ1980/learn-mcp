# Step 07 live test: two users, two companies, two databases

Server: `https://learn-mcp-step-07.iffybutt1990.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets
its own company, named after its email, already holding sample sales data, on the plan
picked when the account is created. Anyone (you, or a judge) can run the whole test
with two email addresses.

| | User 1 | User 2 |
| --- | --- | --- |
| Signs up in | Claude | ChatGPT |
| Plan on the sign-up page | **Shared** (the default) | **Enterprise: own database** |
| Company | named after User 1's email ("A") | named after User 2's email ("B") |
| Where its data lives | shared database, kept apart by row-level security | its own database |

Use two **different email domains or mailboxes**, so the two company names differ (for
example `you@yourname.dev` and `you+retail@gmail.com`).

## 1. Create the two users

1. **Claude** (Settings → Connectors → Add custom connector), add the URL above, connect.
   On the sign-in page click **Create an account instead**, keep **Shared**, sign up as
   **User 1**, then **Allow** (the page names your new company and says it has sample data).
2. **ChatGPT** (Settings → Plugins (developer mode) → add the server), same URL. Create
   **User 2** and pick **Enterprise: own database**.

## 2. Each user sees only their own company

As User 1 in Claude, then User 2 in ChatGPT:

- `Which companies do I belong to?` (one company, named after your email, marked as this connection's)
- `List my 5 most recent orders.` (data straight away: 304 orders in each company)
- `Show my company's settings.` (PKR, July, 0)

## 3. Change settings as an admin

As **User 1 in Claude** (the admin of A):

- `Change our sales threshold to 50,000 PKR and make the fiscal year start in January.` → saved.

## 4. One user in two companies; settings as a member are refused

1. As **User 1 in Claude**: `Invite USER2_EMAIL to my company as a member.` Claude shows an
   accept link (this server sends no email).
2. Open the link in the browser where User 2 signed in, and press **Accept and join**.
3. In **ChatGPT**, reconnect the server (disconnect, then connect). The **Choose a company**
   page lists both companies: pick **A**.
   - `Which companies do I belong to?` → two, A marked.
   - `List my 5 most recent orders.` → A's orders.
   - `Change the sales threshold to 1 PKR.` → refused: `403 Forbidden: only company admins…`
4. Reconnect and pick **B**: the same settings change is saved (User 2 is B's admin).
5. Reconnect and pick **A** again: it lands in A without bouncing back to the picker.

## 5. Another company's order by id is refused

Order numbers are per company, and every company starts with the sample orders SO-1001 to
SO-1303. So use an order only B has:

1. As **User 2 in B**: `Record an order for my biggest customer: 2 units of my best-selling
   product.` It gets the next number, **SO-1304**.
2. As **User 1 in Claude** (company A; record no order in A first):
   `Show me order SO-1304.` → not found in your company. No tool can read another
   company's orders, and none takes a company or user id.

Then swap apps (User 1 in ChatGPT, User 2 in Claude) and repeat sections 2 and 5, so both
apps show both users.

## 6. Confirm which database each company reached (owner only)

These need the project's `.env`, so only you can run them, from `step-07-multi-tenancy/`:

- Live, per call: start the next command, then use a tool as each user. Each call logs
  `tenant_db` with the company, `tier` and `binding`: `HYPERDRIVE` for A,
  `HYPERDRIVE_RETAILER` for B.

  ```bash
  pnpm exec wrangler tail learn-mcp-step-07 --format pretty
  ```

- Where the rows are: A under `HYPERDRIVE`, B under `HYPERDRIVE_RETAILER` (with the catalog
  line `B → enterprise`), and SO-1304 counted only in B's database:

  ```bash
  pnpm db:where --remote --url-env STEP07_DATABASE_URL
  ```

- Who is connected: `stockroom_app` sessions from Cloudflare on each database, never the owner:

  ```bash
  pnpm db:sessions --url-env STEP07_DATABASE_URL
  ```

  ```bash
  pnpm db:sessions --url-env HYPERDRIVE_RETAILER_STEP07_DATABASE_URL
  ```

## Screenshots the checklist needs

In `step-07-multi-tenancy/` (crop out anything private): `claude.png` and `chatgpt.png`,
showing two users in different companies each seeing only their own data, and a
cross-company request being refused. Add more files if needed, for example
`chatgpt-picker.png` (the Choose a company page) or `claude-2.png` (the member's 403).
