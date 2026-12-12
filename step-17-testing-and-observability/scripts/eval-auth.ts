/**
 * Gets an OAuth access token for the eval account on a deployed server, the
 * same way Claude and ChatGPT do: sign in, register a client (DCR), authorize
 * with PKCE, accept the consent screen, swap the code for a token.
 *
 * The account is a throwaway one only the evals use (EVAL_EMAIL and
 * EVAL_PASSWORD in .dev.vars). If it doesn't exist yet it is created, on a demo
 * server with the shared plan, and gets sample data on first use (evals.ts).
 * The token is kept in memory only, never written to disk.
 */

const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const SCOPE = "openid offline_access stockroom:read stockroom:write stockroom:admin";

function base64url(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

function cookiesFrom(response: Response, previous = ""): string {
  const jar = new Map(previous ? previous.split("; ").map((c) => c.split("=", 2) as [string, string]) : []);
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";")[0]!;
    const index = pair.indexOf("=");
    jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function evalToken(serverUrl: string, email: string, password: string): Promise<string> {
  const origin = new URL(serverUrl).origin;
  const post = (path: string, body: unknown, cookie = "") =>
    fetch(`${origin}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });

  // Sign in, or create the account the first time.
  let response = await post("/api/auth/sign-in/email", { email, password });
  if (response.status !== 200) {
    response = await post("/api/auth/sign-up/email", { email, password, name: "Eval Runner", demoPlan: "shared" });
    if (response.status !== 200) throw new Error(`Eval sign-up failed: HTTP ${response.status} ${await response.text()}`);
  }
  let cookie = cookiesFrom(response);

  // Register a client, as an MCP client without a metadata document would.
  response = await post("/api/auth/oauth2/register", {
    client_name: "Stockroom evals",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  if (response.status >= 300) throw new Error(`Client registration failed: HTTP ${response.status} ${await response.text()}`);
  const clientId = ((await response.json()) as { client_id: string }).client_id;

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: "evals",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  });
  // Better Auth answers either a 302 to the consent page or, for a fetch, JSON
  // {redirect: true, url}; accept both so a library update doesn't break the evals.
  response = await fetch(`${origin}/api/auth/oauth2/authorize?${query}`, { redirect: "manual", headers: { cookie } });
  const location =
    response.headers.get("location") ??
    (response.headers.get("content-type")?.includes("json") ? ((await response.clone().json()) as { url?: string }).url : undefined) ??
    "";
  const consent = new URL(location, origin);
  if (consent.pathname !== "/consent") throw new Error(`Expected the consent page, got ${consent.pathname} (HTTP ${response.status})`);
  cookie = cookiesFrom(response, cookie);

  response = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: consent.search.slice(1) }, cookie);
  if (response.status !== 200) throw new Error(`Consent failed: HTTP ${response.status} ${await response.text()}`);
  const callback = new URL(((await response.json()) as { url: string }).url);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("No authorization code came back from the consent step.");

  response = await fetch(`${origin}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: `${origin}/mcp` }),
  });
  const token = (await response.json()) as { access_token?: string; error?: string };
  if (!token.access_token) throw new Error(`Token exchange failed: ${JSON.stringify(token)}`);
  return token.access_token;
}
