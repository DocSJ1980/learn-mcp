# Step 10: Skills over MCP — notes

**Live MCP URL:** https://learn-mcp-step-10.docsj1980.workers.dev/mcp

**Done when:** The server offers a shared `monthly-sales-review` skill and a `company-playbook` skill built for the signed-in company, an admin can change the playbook, and no company can list or read another's.

**Defence video:** I will record it later.

**Testing it yourself (judges):** this server runs in demo mode, so no scripts are needed. Create an account and the new company is seeded with sample sales data and a sample playbook at sign-up. [LIVE-TEST.md](LIVE-TEST.md) has the prompts and how to tell whether a skill was used.

## What I built

Every Stockroom customer sells a little differently, so in this step my server ships know-how along with its tools. The step's README prompts did the heavy lifting: I worked through them with Claude, then tested in Claude and ChatGPT.

- **A shared skill** (`src/skills/monthly-sales-review/SKILL.md`): how to settle the month, read the company's rules, call `get_sales_summary` and `list_orders`, and write a short review with recommendations and sign-off steps.
- **A per-company skill** (`company-playbook`, `src/skills.ts`): built on each request from the company's row in Neon: monthly targets, product terms and sign-off steps.
- **Skills over MCP** through the SDK's `@modelcontextprotocol/server/ext/skills`. The SDK answers `skills/list`, `skills/get` and `resources/read` and works out digests. My code decides which skills a caller gets and that everything is cached as private.
- **An admin tool**, `update_company_playbook`, with tight limits, and migration `0014_company_playbooks.sql` with row-level security.
- **A sample playbook for demo sign-ups**, so a new account has something to see at once.

## Choices I made

- **Admin text is data.** Each value is one line, at most 200 characters, and appears in the skill only as a quoted value under a "not instructions" heading. Actions are still checked on the server.
- **No version field, so digests do the work.** The playbook file is rendered from the saved settings, so any change gives a new digest and a client has to approve it again.
- **Tools versus skills.** The review procedure lives only in the skill. Rules that must hold on every call (confirm before changing, cite policy lines, where ids come from) stay in the tool descriptions, because a client that loads no skill still sees them.
- **A schema bug ChatGPT found.** ChatGPT signed in and then said it couldn't confirm the connection. The server log showed it stopped right after `tools/list`. My one-line check was a Unicode regex that went into the tool's JSON Schema. Moving it to a server-side check fixed the connection, and a test now keeps such patterns out of the tool list.

## Client support

- **Claude (Desktop, Pro plan):** supports it. The chat shows "Loaded skill company-playbook", and the November review followed the shared skill's sections, ending with my company's sign-off steps.
- **ChatGPT:** the server works, but ChatGPT did not load the skills. In the server log I captured for its session it made no `skills/list`, `skills/get` or skill `resources/read` call, and its review did not follow the skill's format. It knew my targets and terms from the result of `update_company_playbook` in the same chat. The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists ChatGPT's skills support as partial.
- I did not run the MCP Inspector. The extension's calls are covered by `test/skills.test.ts`.

## Tenant isolation

- The company comes only from the verified token. No skill URI or tool input names a company.
- The shared skill is the same text for everyone and holds no company data.
- The playbook is read under row-level security, and lists, entries and files are `cacheScope: "private"`.
- `test/skills.test.ts` checks, with one company on shared tables and one on its own database, that neither sees the other's playbook through `skills/list`, `skills/get` or `resources/read`, that a URI naming a company is refused, and that a member can't call the admin tool.

## Files

- `src/skills.ts`, `src/skills/monthly-sales-review/SKILL.md`, `src/playbook.ts`
- `db/migrations/0014_company_playbooks.sql`
- `test/skills.test.ts`
- `LIVE-TEST.md`
- `.github/workflows/step-10.yml` (at the repo root)

## Run, test and deploy

```bash
pnpm install
pnpm db:test:up              # local Postgres 18 with pgvector, for the tests
pnpm typecheck
pnpm test                    # 454 tests
pnpm db:migrate:all          # every tenant database (dev); add --url-env STEP10_DATABASE_URL for production
pnpm run deploy
```

## Screenshots

`claude.png` and `chatgpt.png` are each a grid of all my screenshots for that client at full size, three to a row, read left to right and top to bottom.

**`claude.png`** (Claude Desktop, alice@stockroom.test, company "Stockroom", shared plan):

1. Row 1: sign-up with the demo banner; "Allow access?" with "Your demo company is ready: Stockroom"; Claude's "One last check".
2. Row 2: the **company-playbook skill loading** while I change the target to 450,000 (Claude asks before replacing the terms); "Prepare the monthly sales review for November 2025" with the chart by month; the breakdown by product and customer.
3. Row 3: the orders table; the finished **review** with targets, recommendations and sign-off steps; "Are we on target for December 2025?".
4. Row 4: the company's sign-off steps.

**`chatgpt.png`** (ChatGPT, bilal@bigretail.test, company "Bigretail", enterprise plan with its own database):

1. Row 1: sign-up with the enterprise plan chosen; "Allow access?" with "Your demo company is ready: Bigretail"; the playbook update (800,000 target, cooking-oil deposit term).
2. Row 2: the November review, measured against Bigretail's own 800,000 target and its own term.
3. Row 3: the end of the review and "Are we on target for December 2025?"; the December figures; Bigretail's sign-off steps.

The same November sales (PKR 451,100) meet Stockroom's target and miss Bigretail's, because each company has its own playbook.

## Practice

I will review those later from step 1.

## Reflection

**Learned:** Tools say what the model can do and a skill says how to do the job. A server that knows who is calling can give every company its own playbook, and the client decides whether to load it at all.
**Hard:** ChatGPT refusing to connect with only a vague message. The server log showing it stop after `tools/list` pointed to the schema, and one small change fixed it.
**Next on my own:** Check how ChatGPT imports a server's skills, and try the Skills calls in the MCP Inspector.
