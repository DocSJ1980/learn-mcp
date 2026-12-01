# Step 02: Designing Good Tools — notes

**Live MCP URL:** https://learn-mcp-step-02.iffybutt1990.workers.dev/mcp

## What I built

I replaced step 01's demo tools with Stockroom's account-notes toolset: short notes a sales rep keeps about a customer account. Every copy of the Worker reads the notes from Workers KV (binding `NOTES`), so none are kept in the Worker's memory. Usage of cloudflare workers as mcp servers was new for me. I have been using cloudflare to manage my domains and very recently i deployed a landing page to cloudflare workers but this use case was totally new for me. The readme really helped and everything went smoothly, mcp working great. Especially both claude and chatgpt were able to invoke the mcp tools without explicitly directing them to use MCP.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Previews with ids. Optional `account` filter, paginated with `cursor` and `next_cursor` | read-only, idempotent |
| `get_note` | One note in full, by id | read-only, idempotent |
| `create_note` | Saves `account`, `category` (call, meeting, follow_up or general), `body` (up to 2,000 characters) and an optional `follow_up_on` (YYYY-MM-DD) | not read-only, not destructive |
| `delete_note` | Permanently deletes one note by id | destructive, idempotent |

Every tool returns `structuredContent` that matches its `outputSchema`, plus a one-line text summary. "Not found", a malformed id, a bad date or an over-long note all come back as `isError: true`, with a message that tells the model what to do next, usually "call list_notes".

`src/bad-notes.ts` is a deliberately bad version, which is never registered. `DESIGN.md` compares the two.

## Choices I made

- **Short ids (`n_` + 12 hex).** They are easy for a model to copy back exactly. The schema checks the pattern, so a made-up id like "42" fails early with a hint.
- **Summary in KV metadata.** Each note's preview is saved as KV metadata, so `list_notes` is one `list()` call, not one `get()` per note.
- **Pagination by KV's own cursor.** The server keeps nothing between calls. With an `account` filter, a page can hold fewer notes than `limit`, so the description tells the model to keep paging while `has_more` is true.
- **Eventual consistency.** KV can take up to a minute to show a new key in `list()`. The `list_notes` description says to use `get_note` for a note created just now.
- **Note text is labelled as user data** in `get_note`'s output, so instructions hidden in a note are not followed.
- **Notes are shared by everyone in this step.** They become per-user in step 4, when sign-in arrives.
- **`env` from `cloudflare:workers`.** This lets the MCP handler stay at module level while each request's server still gets the KV binding.

## Files

- `src/index.ts`: the Worker. Routes `/mcp` to the handler.
- `src/notes.ts`: `buildServer(kv)` and the four tools.
- `src/notes-store.ts`: all KV reads and writes, plus the note schemas.
- `src/bad-notes.ts`: the bad example (never registered).
- `test/notes.test.ts`: 13 tests in the Workers runtime, covering definitions, the KV lifecycle, filtering, pagination, 20 concurrent creates and the error paths.
- `DESIGN.md`: the bad-versus-good comparison.

## Run, test and deploy

Run these from this folder.

```bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run dev                                 # http://localhost:8787/mcp, uses local simulated KV
pnpm exec wrangler kv namespace create NOTES  # once; put the id in wrangler.jsonc
pnpm run deploy
```

Inspect it locally with `pnpm dlx @modelcontextprotocol/inspector`, transport **Streamable HTTP**, URL `http://localhost:8787/mcp`.

## Tool-selection prompts (Claude and ChatGPT)

1. "Note that I called Ali at Karachi Foods today and he wants the new price list by Friday." → `create_note` (category `follow_up` or `call`, with a `follow_up_on` date)
2. "What do we have on Karachi Foods?" → `list_notes` with `account`
3. "Show me the full text of that note." → `get_note` with the id from the list
4. "Record that I met Sana from Lahore Traders about Q1 stock." → `create_note` (category `meeting`)
5. "Delete the Karachi Foods price-list note, it's done." → `list_notes` to find the id, then `delete_note` (the host should ask for confirmation)

## Screenshots

- `claude.png`: Claude choosing the right notes tool.
- `chatgpt.png`: the same in ChatGPT.
