import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAuth } from "../src/auth";
import { SCOPES, TOOL_SCOPES } from "../src/scopes";
import { addMember, mcpRequest, signUp } from "./helpers";
import { base64url, claimsOf, connect, FULL_SCOPE, mcp, registerClient, RESOURCE } from "./oauth-flow";

/**
 * Step 16, SECURITY.md R4 and R5: every token is checked for issuer, audience
 * and expiry, and every tool for its scope, before any tool code runs.
 *
 * The forged tokens are signed with the server's OWN key (Better Auth's signJWT),
 * so the signature is valid and only the claim under test is wrong. That proves
 * the claim itself is checked, not just the signature.
 */

const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
  exports.default!.fetch(mcpRequest("tools/call", { name, arguments: args }, name, token));

/** A real token from the full sign-in flow, and its claims. */
async function realToken(scope = FULL_SCOPE) {
  const user = await signUp("Alice");
  const token = await connect(user.cookie, await registerClient(), undefined, scope);
  return { user, token, claims: claimsOf(token) };
}

/** Re-signs the claims with the server's own signing key, changing only what the test says. */
async function resign(claims: Record<string, unknown>, change: Record<string, unknown>): Promise<string> {
  const { token } = await getAuth(env).api.signJWT({ body: { payload: { ...claims, ...change } } });
  return token;
}

/** A token signed by a key this server never published (an attacker's own key pair). */
async function signedByStranger(claims: Record<string, unknown>): Promise<string> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "stranger" })).buffer as ArrayBuffer);
  const body = base64url(new TextEncoder().encode(JSON.stringify(claims)).buffer as ArrayBuffer);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${base64url(signature)}`;
}

const expect401 = async (token: string) => {
  const response = await mcp(token);
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate") ?? "").toMatch(/^Bearer /);
};

describe("tokens: issuer, audience, expiry, signature (R4)", () => {
  it("accepts the real token, issued for this server's /mcp", async () => {
    const { token, claims } = await realToken();
    expect(claims.aud).toContain(RESOURCE);
    expect((await mcp(token)).status).toBe(200);
  });

  it("refuses a token for another audience (a billing service), though our own key signed it", async () => {
    const { claims } = await realToken();
    await expect401(await resign(claims, { aud: "https://billing.stockroom.example/api" }));
  });

  it("refuses a token from another issuer", async () => {
    const { claims } = await realToken();
    await expect401(await resign(claims, { iss: "https://evil.example/api/auth" }));
  });

  it("refuses an expired token", async () => {
    const { claims } = await realToken();
    const past = Math.floor(Date.now() / 1000) - 3600;
    await expect401(await resign(claims, { iat: past - 60, exp: past }));
  });

  it("refuses a token signed with a key this server never published", async () => {
    const { claims } = await realToken();
    await expect401(await signedByStranger(claims));
  });

  it("refuses a token whose company the user doesn't belong to (a forged org claim)", async () => {
    const { claims } = await realToken();
    const other = await signUp("Bilal");
    // Signed by our key, right audience, but the company is someone else's: membership is re-read in D1.
    await expect401(await resign(claims, { org_id: other.personalOrgId }));
  });

  it("never passes the user's token on: only index.ts reads it, and nothing forwards it", async () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    // Who reads the incoming Authorization header: only requireMcpAuth's caller, index.ts.
    const readers = Object.entries(sources).filter(([, text]) => /headers\.get\(\s*["']authorization["']/i.test(text)).map(([f]) => f);
    expect(readers.every((f) => f.endsWith("/index.ts"))).toBe(true);
    // Who sends a bearer token out: only the laptop embedding script, with ITS OWN Workers AI token from .env.
    const senders = Object.entries(sources).filter(([, text]) => /authorization["']?\s*:\s*`Bearer/i.test(text)).map(([f]) => f);
    expect(senders).toEqual(["../src/embeddings.ts"]);
    expect(sources["../src/embeddings.ts"]).toMatch(/restEmbedder\(accountId: string, token: string/);
  });
});

describe("scopes per tool (R5)", () => {
  it("lists a scope for every tool the server registers, and nothing else", async () => {
    const { token } = await realToken();
    const response = await mcp(token);
    const tools = ((await response.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    // load_sample_data only exists on demo servers, so it may be missing here.
    expect(tools.sort()).toEqual(Object.keys(TOOL_SCOPES).filter((t) => t !== "load_sample_data").sort());
  });

  it("answers a token without stockroom:read with 403 insufficient_scope, before any tool runs", async () => {
    const { token } = await realToken("openid offline_access");
    const response = await mcp(token);
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toMatch(/error="insufficient_scope"/);
    expect(response.headers.get("www-authenticate")).toContain(SCOPES.read);
  });

  it("lets a read-only token read, and answers a write with 403 naming stockroom:write", async () => {
    const { token } = await realToken(`openid offline_access ${SCOPES.read}`);
    expect((await call(token, "view_draft")).status).toBe(200);

    const write = await call(token, "clear_draft");
    expect(write.status).toBe(403);
    const challenge = write.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/error="insufficient_scope"/);
    expect(challenge).toContain(`scope="${SCOPES.write}"`);
    expect(challenge).toContain("resource_metadata=");
  });

  it("refuses an admin tool to an admin whose token lacks stockroom:admin (the scope guard)", async () => {
    const { token } = await realToken(`openid offline_access ${SCOPES.read} ${SCOPES.write}`);
    const response = await call(token, "list_company_members");
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${SCOPES.admin}"`);
  });

  it("refuses an admin tool to a member whose token has stockroom:admin (the role guard in D1)", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "member");
    const token = await connect(member.cookie, await registerClient(), owner.personalOrgId, FULL_SCOPE);
    expect(claimsOf(token).scope).toContain(SCOPES.admin);

    const response = await call(token, "list_company_members");
    expect(response.status).toBe(200);
    const result = ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^403 Forbidden/);
  });
});
