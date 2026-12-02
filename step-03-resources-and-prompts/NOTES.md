# Step 03: Resources and Prompts — notes

**Live MCP URL:** https://learn-mcp-step-03.iffybutt1990.workers.dev/mcp

## What I built

The step 02 account-notes server, now reachable all three MCP ways:

- **Tools (the model chooses):** `list_notes`, `get_note`, `create_note`, `delete_note`, unchanged from step 02.
- **Resources (the app or user chooses):** every note is a resource at `note://{id}`, through one resource template. `resources/list` shows the notes with a title like `Karachi Foods · call · 2026-12-01`, and `resources/read` returns the note as plain text, labelled as user data.
- **Prompt (the user chooses):** `summarize_notes`, with one optional `tag` argument, gives a manager's weekly summary. A tag that names a category (`call`, `meeting`, `follow_up`, `general`) focuses on that category, and anything else is read as an account name.

When `create_note` or `delete_note` changes the notes, the server sends `notifications/resources/list_changed` through the handler's `notify` controls.

It was built beautifully but had a hard time getting it working claude desktop, when i added through plugins from claude desktop only 4 tools showed but prompts and resources did not show, however adding through `claude mcp add --transport http -s user learn-mcp-step-03 https://learn-mcp-step-03.iffybutt1990.workers.dev/mcp` resolved the issue and all tools were available. Chatgpt setup did not cause much trouble and everything worked out of the box after adding through plugins/add custom mcp server.

## Choices I made

- **Own KV namespace.** Step 03 uses a new namespace (`NOTES_STEP_03`, binding still `NOTES`), so deleting notes while testing step 03 can't touch step 02, which is still being graded.
- **A template, not one registration per note.** One `note://{id}` template serves every note. Its `list` callback fills `resources/list`, so hosts can still show each note in their attach menu.
- **The list is capped at 100 notes.** A host shows `resources/list` as a picker, and a picker of thousands is no use. `list_notes` still pages through all of them.
- **Not found is a protocol error.** Reading a deleted or malformed `note://` address throws `ResourceNotFoundError`, which the SDK sends as the spec's invalid-params error with the URI, instead of returning empty content.
- **Private, uncached reads.** Note reads carry `cacheScope: "private"` and `ttlMs: 0`: notes change often, and from step 4 they belong to one user.
- **The prompt only builds text.** It reads no notes and changes nothing. It tells the model to page through `list_notes` until `has_more` is false, read full notes with `get_note` or an attached `note://` resource, and treat note text as data.

## Why the list-changed notification rarely arrives, and why that is fine

The server is stateless: every request may reach a different copy of the Worker, and none of them keeps a list of who is listening. `handler.notify.resourcesChanged()` publishes only to clients that hold an open `subscriptions/listen` stream on the **same** handler, in the same Worker copy, at that moment. I checked this locally: with a listen stream open, `create_note` produced `notifications/resources/list_changed` on it. A client that isn't listening, or is connected to another copy, simply sees the new list the next time it calls `resources/list`. Nothing breaks if a notification is missed, because nothing depends on it. Delivering it reliably everywhere would need shared state (a Durable Object, step 11).

## Why prompts are rarely used, and how a skill (step 10) differs

Prompts are still in the 2026-07-28 spec and not deprecated, but few servers ship them:

- **Who picks it.** A prompt is picked by the user from a menu, so it helps only if the user knows it exists and the client shows a menu. A skill is picked by the **model**, which reads the skill's short description and loads it when the task needs it.
- **When it loads.** A prompt's text lands in the chat once, when the user runs it. A skill loads on demand, in the middle of a task, and can bring several files with it.
- **Across clients.** Prompt support differs: Claude Code shows MCP prompts as `/mcp__<server>__<prompt>` commands, the claude.ai connector menus didn't show mine, and the Codex app doesn't show MCP prompts at all today. A skill is served as `skill://` resources and works wherever the model can read them, so it travels better.

So for a reusable procedure like "summarize the week's notes", a skill is the better long-term home. The prompt is kept small here to learn the primitive.

## Tool, resource or prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| Browse or search notes (`list_notes`) | Tool | The model decides when it needs them, with arguments it picks (account filter, page) |
| Read one note (`get_note`) | Tool **and** resource | As a tool, the model fetches it mid-task. As `note://{id}`, the user attaches it on purpose, and clients without resource support still have the tool |
| Save a note (`create_note`) | Tool | It changes data. Resources and prompts are read-only by design |
| Delete a note (`delete_note`) | Tool, marked destructive | It changes data, and the host can ask for confirmation |
| Weekly summary (`summarize_notes`) | Prompt | A task the user starts on purpose. It should move to a skill in step 10 |

What I'd move later: `summarize_notes` becomes a skill in step 10. Nothing else should move: a read-only tool beside the resource is the fallback for clients that don't show resources.

## Files

- `src/index.ts`: the Worker. Routes `/mcp` to the handler and passes `notify.resourcesChanged()` to the server.
- `src/notes.ts`: `buildServer(kv, onNotesChanged)` and the four tools. It registers the resources and the prompt.
- `src/resources.ts`: the `note://{id}` template, its list and read callbacks.
- `src/prompts.ts`: the `summarize_notes` prompt.
- `src/notes-store.ts`: all KV reads and writes, plus the note schemas (unchanged).
- `test/notes.test.ts`: the 13 step 02 tool tests.
- `test/resources-prompts.test.ts`: 8 tests for the template, resources/list, resources/read (including deleted and malformed ids), prompts/list and prompts/get.

## Run, test and deploy

Run these from this folder.

```bash
pnpm install
pnpm run typecheck
pnpm test                                             # 21 tests in the Workers runtime
pnpm run dev                                          # http://localhost:8787/mcp, local simulated KV
pnpm exec wrangler kv namespace create NOTES_STEP_03  # once; its id is in wrangler.jsonc
pnpm run deploy
```

Inspect it locally with `pnpm dlx @modelcontextprotocol/inspector`, transport **Streamable HTTP**, URL `http://localhost:8787/mcp`. The **Resources** tab lists the notes and reads one, and the **Prompts** tab runs `summarize_notes`.

## How each client shows resources and prompts today

What I saw on 2026-12-01 and 2026-12-02, with the server answering `resources/list`, `resources/templates/list` and `prompts/list` correctly on protocol versions 2026-07-28, 2025-11-25 and 2025-06-18:

- **Claude Desktop, as a claude.ai custom connector (URL only):** connected, and the four tools work, but the "+" menu shows no notes to attach and `/` offers no `summarize_notes` command. Removing and re-adding the connector changed nothing.
- **Claude Desktop Code tab, with the server added as a Claude Code MCP server** (`claude mcp add --transport http -s user learn-mcp-step-03 <url>`): all four tools, the `note://` resources and the `summarize_notes` prompt show up and work. With the default local scope (no `-s user`), the server is tied to the folder where I ran the command, so a Desktop session in another folder didn't see it.
- **Codex app (my ChatGPT client):** its plugin page lists only the four tools. It uses the tools, but doesn't offer MCP resources or prompts.
- **MCP Inspector:** lists and reads the `note://` resources and runs `summarize_notes`. I used it as the proof for resources and prompts.

This is why the tools stay: `list_notes` and `get_note` reach the same data in every client, whatever it shows of resources and prompts.

## Screenshots

- `claude.png`: Claude Desktop (Code tab, user-scope MCP server) attaching a `note://` resource and running `summarize_notes`.
- `chatgpt.png`: the same server in the Codex app (my ChatGPT client), using the notes tools.
- `inspector.png`: the MCP Inspector reading a `note://` resource and running `summarize_notes`.

## Reflection

**Learned:** My grip on `claude mcp` command was week but this step made me paractice by adding and removing mcps through claude cli and also setting the scope in the claude add command.
**Hard:** MCP added through claude desktop plugins add option behaved differently than the one added through cli (it showed both prompts and resources, which were present on the same server, that were not shown when added through claude desktop app)
**Next on my own:** Look into how Claude's connectors and Claude Code each handle MCP resources and prompts.
