# Step 04: Adding Authorization with Better Auth and D1 — notes

**Live MCP URL:** https://learn-mcp-step-04.iffybutt1990.workers.dev/mcp

**Done when:** I did not think this project to come at this stage so easily, the instructions given in readme were spot on and really helped me to verify the work and steer the working of claude. My mcp creates a company everytime a user signs up and adds the user to that company as admin and all notes created are in that company and are completely inaccessible to other users.

**Defence video:** I will make it later atleast after step 10.

## What I built

The step 03 notes server, now behind sign-in, with every user inside a company:

- **Sign-in with OAuth.** Better Auth is the server's own OAuth authorization server, with its data in Cloudflare D1. When I add the connector in Claude or ChatGPT, they get a 401 from `/mcp`, follow the discovery link, send me to the sign-in page, and get back an access token they send on every request.
- **Companies and roles.** Every user belongs to a company (a tenant) as `admin` or `member`, through Better Auth's organization plugin. A new account creates a personal company with its owner as admin. Someone in more than one company picks one on a "Choose a company" page while connecting.
- **Per-user notes.** Notes stay in Workers KV, now under `org:<orgId>:user:<userId>:note:<noteId>`, so each user sees only their own notes in the company they connected with.
- **An admin-only tool.** `list_company_members` lists the people in the caller's company. A member gets `403 Forbidden: only company admins can list the company's members…`.
- Tools, resources (`note://{id}`) and the `summarize_notes` prompt from step 03 work as before, now per user.

## How a request is checked

1. `requireMcpAuth` (from `@better-auth/mcp`) checks the bearer token: signature against our `/api/auth/jwks` keys, issuer, expiry, audience (must be this server's `/mcp`) and `azp`. No or bad token: 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. `resolveTenant` (`src/tenant.ts`) takes the user from `sub` and the company from the `org_id` claim, then looks the pair up in D1's `member` table on this request. No membership: 401 `invalid_token`, so the client signs in again. The role comes from that row, not from the token.
3. The MCP server for this request is built with that tenant (`src/mcp.ts`), so every tool, resource and prompt is bound to it. No tool takes a company or user ID.

## Choices I made

- **Better Auth's `mcp()` plugin** as the OAuth server, plus `jwt()` for signed tokens, `organization()` for companies and roles, and `cimd()` for Client ID Metadata Documents. Versions pinned at 1.7.29.
- **CIMD first, DCR as the fallback.** The 2026-07-28 spec prefers CIMD. DCR stays on for older clients, capped at 5 registrations per minute per address because it needs no sign-in.
- **The company goes in the token, the role does not.** `org_id` is written into the signed token when it is issued (and re-checked on every refresh). The role is read from D1 on every call, so a demotion or removal takes effect on the next call, not when the token expires.
- **Better Auth is built per request** (`getAuth` in `src/auth.ts`). Sharing one instance across requests crashed the local server with a 500: Better Auth starts async work when it is created, and the Workers runtime won't let one request wait on a promise another request created.
- **Our own CIMD fetcher** (`src/cimd-fetch.ts`). Better Auth's is Node-only. Ours allows only https on public domain names (no IP addresses, no localhost or `.internal`), never follows redirects, and times out after 5 seconds, so nobody can use the client_id URL to make our server fetch an internal address.
- **Only the grants an MCP client needs:** `authorization_code` and `refresh_token`. Better Auth also allows `client_credentials` by default, which would issue a token with no person behind it.
- **Rate limits counted in D1 by `cf-connecting-ip`**, because memory isn't shared between Worker copies and `x-forwarded-for` can be forged.
- **Plain HTML pages** for sign-in, choose company and consent, with a strict Content-Security-Policy (`frame-ancestors 'none'`, nonce scripts). The consent page shows the host the code goes back to, since anyone can register a client with any name.
- **Own D1 database and KV namespace** for step 04 (`learn-mcp-step-04-auth`, `NOTES_STEP_04`), so step 02 and 03 stay untouched while they are graded.
- **Known limit:** email addresses aren't verified, because this step sends no email. Adding verification (for example with Resend) fits a later step that needs real email, such as invitations.
- **Skipped:** the optional SSO prompt (9).

## Which sign-in method Claude and ChatGPT used

Both used **CIMD**, not DCR. From the live `oauthClient` table on 2026-12-02:

| Client | client_id | Method |
| --- | --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | `cimd` |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | `cimd` |

## Tenant isolation

- **Where the company comes from:** only the verified token's `org_id`, chosen when the user connected. It is never a tool argument.
- **What stops another company's data coming back:** every KV read, write, delete and list uses the caller's own `org:<orgId>:user:<userId>:` prefix. Another user's note id is looked up under *your* prefix, so it isn't found, and the answer is the same as for a note that doesn't exist. An ID containing `:` is refused, so no ID can reach into another prefix.
- **Which tests prove it** (`test/tenancy.test.ts`, `test/auth.test.ts`): Alice's note can't be read, listed, deleted or attached as a resource by someone in another company, by a colleague in her company, or by Alice herself connected through another company; a member gets 403 from the admin tool; a removed member's still-valid token gets 401; a demotion counts on the next call; a token naming a company the user never joined is refused; and the full OAuth flow issues a token with the right `org_id` that `/mcp` accepts.
- **Live:** Bilal (Codex app) saw no notes while Alice's Karachi Foods note existed in her company (`chatgpt.png`).

## Security review (prompt 8, against the live server)

Forged `alg: none` token, garbage token and token in the URL: 401. Unregistered redirect URI and sign-in without PKCE: refused. `javascript:`, plain `http://` and fragment redirect URIs: refused at registration. CIMD client IDs on `127.0.0.1`, `localhost`, `169.254.169.254` and `*.internal`: refused before any fetch. Cross-origin calls to the sign-in API and to `/mcp`: 403. Cookies are `HttpOnly`, `SameSite=Lax` and `Secure`. The only secret, `BETTER_AUTH_SECRET`, is set with `wrangler secret put` and isn't in git.

## Files

- `src/index.ts`: routing. `/mcp` behind `requireMcpAuth` and the membership check; `/.well-known/*` and `/api/auth/*` to Better Auth; the three pages.
- `src/auth.ts`: the Better Auth configuration.
- `src/tenant.ts`: the tenant type, membership lookups, `resolveTenant` and the KV key prefix.
- `src/mcp.ts`: the MCP handler, built per request for one tenant.
- `src/notes.ts`, `src/notes-store.ts`, `src/resources.ts`, `src/prompts.ts`: the step 03 tools, resources and prompt, now tenant-scoped, plus `list_company_members`.
- `src/members.ts`: reads a company's members from D1.
- `src/pages.ts`: sign-in, choose company and consent pages.
- `src/cimd-fetch.ts`: the Workers-safe CIMD fetcher.
- `migrations/0001_better_auth.sql`: Better Auth's D1 tables (generated from `src/auth.ts` with `pnpm run auth:schema`).
- `scripts/seed-test-users.mjs`: local test users (Alice and Amir in Company A, Bilal in Company B).
- `test/`: 60 tests in the Workers runtime, including the CIMD fetcher refusing 301, 302, 303, 307 and 308 redirects while letting 304 through.

## Run, test and deploy

Run these from this folder.

```bash
pnpm install
cp .dev.vars.example .dev.vars      # then fill in the values
pnpm run typecheck
pnpm test                            # 60 tests
pnpm run db:migrate:local
pnpm run dev                         # http://localhost:8787/mcp
pnpm run seed:local                  # with dev running
```

Deploy (once per account):

```bash
pnpm exec wrangler d1 create learn-mcp-step-04-auth        # id goes in wrangler.jsonc
pnpm exec wrangler kv namespace create NOTES_STEP_04       # id goes in wrangler.jsonc
pnpm exec wrangler d1 migrations apply learn-mcp-step-04-auth --remote
openssl rand -base64 32 | pnpm exec wrangler secret put BETTER_AUTH_SECRET
pnpm run deploy
```

To see resources and prompts in Claude Code:

```bash
claude mcp add --transport http -s user learn-mcp-step-04 https://learn-mcp-step-04.iffybutt1990.workers.dev/mcp
```

## Screenshots

- `claude-signin-1.png`: our "Allow access?" page when connecting from Claude.
- `claude-signin-2.png`: Claude's "Finish in the desktop app" page after signing in.
- `claude.png`: Claude Desktop saving and listing Alice's note.
- `claude-2.png`: Alice (admin) listing her company's members; the tool can't look at another company.
- `chatgpt-signin.png`: our "Allow access?" page when connecting from ChatGPT.
- `chatgpt.png`: the Codex app (my ChatGPT client) as Bilal: no notes at first (Alice's are not visible), then his own note saved and listed.

## Reflection

**Learned:** How Better Auth's organization plugin puts every user inside a company, and why the company must come from the signed token while the role is looked up in the database on every call, so a removed or demoted member loses access on their very next request.
**Hard:** Keeping Claude in step with the README. It built several prompts ahead on its own defaults, and the list of screenshots reached me only after I had finished testing. I got past it by making it work one README prompt at a time, re-checking each prompt against the README, and asking for the full deliverables list before testing.
**Next on my own:** Single sign-on with Better Auth's SSO plugin (better-auth.com/docs/plugins/sso and the SSO section of field guide F3 in the book), so a client company's staff can sign in with their own company accounts.
