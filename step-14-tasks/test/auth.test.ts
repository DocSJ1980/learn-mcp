import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addMember, authFetch, cookiesFrom, mcpRequest, removeMember, signUp } from "./helpers";

/**
 * The OAuth side, end to end through the Worker: discovery, the 401 that starts
 * sign-in, and a full authorization-code flow (with PKCE) that ends in a token
 * the /mcp endpoint accepts, the way Claude and ChatGPT do it.
 */

const RESOURCE = "http://localhost/mcp";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const get = (path: string) => exports.default.fetch(new Request(`http://localhost${path}`));
const mcp = (bearer?: string) => exports.default.fetch(mcpRequest("tools/list", {}, undefined, bearer));

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/** Registers a client with Dynamic Client Registration, as an older MCP client would. */
async function registerClient(): Promise<string> {
  const response = await authFetch("/api/auth/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  expect(response.status).toBeLessThan(300);
  return ((await response.json()) as { client_id: string }).client_id;
}

/**
 * Runs sign-in to token for an already signed-in browser (cookie), choosing
 * `companyId` on the choose-company page if the server asks.
 */
async function connect(cookie: string, clientId: string, companyId?: string): Promise<string> {
  const { verifier, challenge } = await pkce();
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  let response = await authFetch(`/api/auth/oauth2/authorize?${authorize}`, undefined, cookie);
  let location = new URL(response.headers.get("location") ?? "", "http://localhost");

  if (location.pathname === "/choose-company") {
    expect(companyId).toBeDefined();
    const active = await authFetch("/api/auth/organization/set-active", { organizationId: companyId }, cookie);
    expect(active.status).toBe(200);
    cookie = cookiesFrom(active, cookie);
    response = await authFetch("/api/auth/oauth2/continue", { postLogin: true, oauth_query: location.search.slice(1) }, cookie);
    location = new URL(((await response.json()) as { url: string }).url, "http://localhost");
  }

  expect(location.pathname).toBe("/consent");
  response = await authFetch("/api/auth/oauth2/consent", { accept: true, oauth_query: location.search.slice(1) }, cookie);
  expect(response.status).toBe(200);
  const callback = new URL(((await response.json()) as { url: string }).url);
  expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
  expect(callback.searchParams.get("state")).toBe("state-123");

  const token = await exports.default.fetch(
    new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: RESOURCE,
      }),
    }),
  );
  const body = (await token.json()) as { access_token?: string };
  expect(token.status, JSON.stringify(body)).toBe(200);
  return body.access_token!;
}

function claimsOf(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(payload)) as Record<string, unknown>;
}

describe("discovery", () => {
  it("answers /mcp without a token with 401 and where to sign in", async () => {
    const response = await mcp();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain("resource_metadata=");
  });

  it("rejects a made-up token", async () => {
    const response = await mcp("not-a-real-token");
    expect(response.status).toBe(401);
  });

  it("publishes protected resource metadata for /mcp", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(RESOURCE);
    expect(metadata.authorization_servers).toEqual(["http://localhost/api/auth"]);
  });

  it("publishes authorization server metadata with CIMD and DCR", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe("http://localhost/api/auth/oauth2/register");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("serves the sign-in, choose-company and consent pages with a strict CSP", async () => {
    for (const path of ["/sign-in", "/choose-company", "/consent"]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
  });
});

describe("the OAuth flow, end to end", () => {
  it("issues a token bound to /mcp with the user's company, and /mcp accepts it", async () => {
    const user = await signUp("Alice");
    const clientId = await registerClient();
    const token = await connect(user.cookie, clientId);

    const claims = claimsOf(token);
    expect(claims.aud).toContain(RESOURCE);
    expect(claims.sub).toBe(user.userId);
    expect(claims.org_id).toBe(user.personalOrgId);

    const response = await mcp(token);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain("list_company_members");
  });

  it("asks a user with two companies to choose, and puts the chosen one in the token", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "member");

    const token = await connect(member.cookie, await registerClient(), owner.personalOrgId);
    expect(claimsOf(token).org_id).toBe(owner.personalOrgId);
    expect((await mcp(token)).status).toBe(200);
  });

  it("shuts out a removed member on the next call, although their token hasn't expired", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "member");
    const token = await connect(member.cookie, await registerClient(), owner.personalOrgId);
    expect((await mcp(token)).status).toBe(200);

    await removeMember(owner.personalOrgId, member.userId);
    const response = await mcp(token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("refuses an admin tool to a demoted admin on the next call, with the same token", async () => {
    const owner = await signUp("Alice");
    const second = await signUp("Sana");
    await addMember(owner.personalOrgId, second.userId, "admin");
    const token = await connect(second.cookie, await registerClient(), owner.personalOrgId);
    const listMembers = async () => {
      const response = await exports.default.fetch(
        mcpRequest("tools/call", { name: "list_company_members", arguments: {} }, "list_company_members", token),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    };
    expect((await listMembers()).isError).toBeFalsy();

    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(second.userId, owner.personalOrgId)
      .run();
    const refused = await listMembers();
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/^403 Forbidden/);
  });

  it("remove_member, called by an admin through /mcp, shuts the member out and deletes their refresh tokens", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "member");
    const clientId = await registerClient(); // one client, as one AI app would be
    const ownerToken = await connect(owner.cookie, clientId);
    const memberToken = await connect(member.cookie, clientId, owner.personalOrgId);
    const refreshTokens = async () =>
      (await env.DB.prepare(`SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ?`)
        .bind(member.userId, owner.personalOrgId)
        .first<{ n: number }>())!.n;
    expect((await mcp(memberToken)).status).toBe(200);
    expect(await refreshTokens()).toBeGreaterThan(0);

    const response = await exports.default.fetch(
      mcpRequest("tools/call", { name: "remove_member", arguments: { email: member.email } }, "remove_member", ownerToken),
    );
    const body = (await response.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBeFalsy();

    expect((await mcp(memberToken)).status).toBe(401);
    expect(await refreshTokens()).toBe(0);
  });

  it("refuses to connect a user to a company they don't belong to", async () => {
    const alice = await signUp("Alice");
    const bilal = await signUp("Bilal");
    const response = await authFetch("/api/auth/organization/set-active", { organizationId: bilal.personalOrgId }, alice.cookie);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("rate limiting", () => {
  it("caps open client registration from one address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const response = await authFetch(
        "/api/auth/oauth2/register",
        { client_name: "Spam", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" },
        undefined,
        "192.0.2.88",
      );
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
  });

  it("limits repeated sign-in attempts from one address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await authFetch(
        "/api/auth/sign-in/email",
        { email: "nobody@example.test", password: "wrong-password-123" },
        undefined,
        "192.0.2.77",
      );
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
  });
});
