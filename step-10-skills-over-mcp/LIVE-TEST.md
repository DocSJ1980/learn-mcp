# Step 10 live test: skills in Claude and ChatGPT

Server: `https://learn-mcp-step-10.docsj1980.workers.dev/mcp`

This is a demo deployment: **nothing has to be run by hand.** Every new account gets its own
company with sample sales data, policies, products and a sample playbook.

## 1. Connect two companies

| | Claude (web or Desktop) | ChatGPT |
| --- | --- | --- |
| Add the server | Settings → Connectors → Add custom connector, paste the URL | Settings → Plugins → add the server; or the Codex app |
| Sign in | **Create an account instead** with a first email, then **Allow** | The same with a second email, so it is a second company |

Use a normal chat, not Claude's Code tab.

## 2. Make the two playbooks different

You are the admin of your own company. Say to each client:

- Claude: `Update our company playbook: monthly revenue target 450000, and product terms "Basmati rice is sold on 15-day credit only".`
- ChatGPT: `Update our company playbook: monthly revenue target 800000, and product terms "Cooking oil orders above 50 units need a deposit".`

## 3. Prompts that should trigger each skill

| Prompt | Skill it should use |
| --- | --- |
| `Prepare the monthly sales review for November 2025.` | monthly-sales-review, then company-playbook |
| `Are we on target for December 2025?` | company-playbook |
| `What are our company's sign-off steps before a review is shared?` | company-playbook |

## 4. How to tell the skill was really used

- The client asks you to approve or load the skill (Claude shows the skill's name and the server it came from; the exact wording depends on the app version).
- The answer follows the skill: it names the month, shows the chart and the orders table, compares with **your** target, and ends with **your** sign-off steps as things still to do.
- `pnpm exec wrangler tail learn-mcp-step-10 --format pretty` shows the requests while you ask.
- After step 2, change the playbook again: the file's digest changes, so the client should ask for approval again.

Without the skill, a model may still call the same tools, but it won't list your sign-off steps.

## 5. Check with the MCP Inspector

For a client that doesn't support skills yet:

```bash
pnpm dlx @modelcontextprotocol/inspector
```

Connect to the server URL with Streamable HTTP and sign in when asked. Then:

- **Resources:** read `skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md`.
- **Skills** (if the Inspector version shows it): list, then get each one and compare the digests.

Sign in as the second account and read the playbook again: it must show only that company's values.

## 6. Checks per client

- [ ] The review used monthly-sales-review
- [ ] The playbook shows this company's targets, terms and sign-off steps, and nothing of the other's
- [ ] If the client didn't load skills: the tools still answered, and the support status is written in NOTES.md
