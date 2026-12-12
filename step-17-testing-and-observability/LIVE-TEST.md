# Step 17 live test: testing and observability

Server: `https://learn-mcp-step-17.reddotsesports.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company, where you are the admin. It starts empty and offers sample data the first time you ask
about it. Step 17 adds no new tools: it adds the tests, the evals, the logs and traces, and the
architecture check. So this test is the **manual pass** (does each client pick the right tool and
show the right screen?) and a look at what the server records while you use it.

## 1. Connect

Add the server as a custom connector (Claude) or custom MCP server (ChatGPT). Choose **Create an
account instead**, then **Allow** on the consent page. `Show me my latest orders.` The first time,
answer `Yes, load it.` when it offers sample data. **Expect:** the orders table.

## 2. The manual pass

Type the 30 prompts in [evals/MANUAL-PASS.md](evals/MANUAL-PASS.md), **each in a new chat**, and
mark each one ✅ or ❌ per client. A prompt passes when the client calls the expected tool first,
with sensible arguments, and shows the expected screen. Prompt 29 (the CSV import) is written out in
full at the end of that file.

What differs between clients, so it isn't marked as a failure:

- **Confirmations.** Claude Desktop shows a **form** for a destructive tool (type the word, Submit).
  ChatGPT on the web doesn't show MCP forms yet, so it asks you to type the word in the chat.
- **Tasks.** `generate_sales_report` runs as a task where the client supports MCP Tasks; elsewhere it
  answers at once with a report id that `get_report_status` follows.

For each ❌, write which tool the client chose instead. If the same prompt fails in more than one
client, the tool description is the likely cause; ask Claude to propose a description change, then
run `pnpm evals` again to check it didn't break another prompt.

## 3. Watch the server while you test

In a terminal, in the step folder, ask Claude to run:

```bash
npx cf observability tail --worker learn-mcp-step-17
```

**Expect:** one `tool_call` line for each tool the client calls, with the tool, company id, user id,
request id, trace id, `duration_ms` and `outcome`, and **no** arguments, emails or names. A refused
call (for example `Set our large-sale threshold to 500,000 rupees.` from a member who isn't an admin)
shows a non-`ok` outcome with an `error_type`.

Then pick one `trace` id from those lines and ask Claude to show that trace with
`npx cf o11y telemetry query` (the queries are in [OBSERVABILITY.md](OBSERVABILITY.md)). **Expect:**
the request, Better Auth's D1 reads, a `tool <name>` span, the call limit, and a `db.transaction` span
for the tool's query and another for the audit row.

## 4. The automated checks

These run on every push in GitHub Actions (`.github/workflows/step-17.yml`), and locally:

```bash
pnpm check:architecture   # 7 rules from ARCHITECTURE.md
pnpm typecheck
pnpm test                 # 658 tests, the cross-tenant suite and two real OAuth users included
pnpm evals                # needs OLLAMA_CLOUD_API_KEY in .env and the eval account in .dev.vars
```

**Expect:** all green. The latest eval result is in [evals/RESULTS.md](evals/RESULTS.md).
