import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { authFetch, cookiesFrom, mcpRequest } from "./helpers";

/**
 * The OAuth authorization-code flow (with PKCE) as Claude and ChatGPT run it,
 * shared by auth.test.ts and security-tokens.test.ts (step 16).
 */

// What Claude and ChatGPT ask for: the OIDC scopes plus this server's three (src/scopes.ts).
export const FULL_SCOPE = "openid offline_access stockroom:read stockroom:write stockroom:admin";

export const RESOURCE = "http://localhost/mcp";
export const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

export const get = (path: string) => exports.default!.fetch(new Request(`http://localhost${path}`));
export const mcp = (bearer?: string) => exports.default!.fetch(mcpRequest("tools/list", {}, undefined, bearer));

export function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/** Registers a client with Dynamic Client Registration, as an older MCP client would. */
let registrations = 0;
export async function registerClient(): Promise<string> {
  // A different test IP per registration, so a long test file doesn't trip the registration rate limit.
  const ip = `192.0.2.${++registrations % 250}`;
  const response = await authFetch("/api/auth/oauth2/register", {
    client_name: "Test MCP client",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }, undefined, ip);
  expect(response.status).toBeLessThan(300);
  return ((await response.json()) as { client_id: string }).client_id;
}

/**
 * Runs sign-in to token for an already signed-in browser (cookie), choosing
 * `companyId` on the choose-company page if the server asks.
 */
export async function connect(cookie: string, clientId: string, companyId?: string, scope = FULL_SCOPE): Promise<string> {
  const { verifier, challenge } = await pkce();
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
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

  const token = await exports.default!.fetch(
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

export function claimsOf(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
  return JSON.parse(atob(payload)) as Record<string, unknown>;
}
