import { vi } from "vitest";

/**
 * A fake OIDC identity provider for the SSO tests, standing in for a company's
 * Okta or Entra ID. It answers the four requests Better Auth's SSO plugin makes
 * (discovery, token, JWKS, userinfo) by replacing fetch for its own origin
 * only, and signs real RS256 ID tokens with a key made for this test run.
 */

export const IDP = "https://idp.example.test";
export const CLIENT_ID = "stockroom-test-client";
export const CLIENT_SECRET = "fake-idp-secret-for-tests-only";

type Person = { sub: string; email: string; name: string; email_verified?: boolean };

const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

export async function startFakeIdp() {
  const keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: "test-key", alg: "RS256", use: "sig" };

  // code -> who signed in, and the nonce the authorize request carried.
  const codes = new Map<string, { person: Person; nonce?: string }>();
  const requests: string[] = [];

  async function idToken(person: Person, nonce?: string) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }));
    const claims = { iss: IDP, aud: CLIENT_ID, iat: now, exp: now + 300, email_verified: true, ...person, ...(nonce ? { nonce } : {}) };
    const body = b64url(JSON.stringify(claims));
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${header}.${body}`));
    return `${header}.${body}.${b64url(signature)}`;
  }

  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.origin !== IDP) return realFetch(input as RequestInfo, init);
    requests.push(`${request.method} ${url.pathname}`);
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        return Response.json({
          issuer: IDP,
          authorization_endpoint: `${IDP}/authorize`,
          token_endpoint: `${IDP}/token`,
          jwks_uri: `${IDP}/jwks`,
          userinfo_endpoint: `${IDP}/userinfo`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
          scopes_supported: ["openid", "email", "profile"],
          code_challenge_methods_supported: ["S256"],
        });
      case "/jwks":
        return Response.json({ keys: [publicJwk] });
      case "/token": {
        const form = new URLSearchParams(await request.text());
        const grant = codes.get(form.get("code") ?? "");
        if (!grant) return Response.json({ error: "invalid_grant" }, { status: 400 });
        codes.delete(form.get("code")!);
        return Response.json({
          access_token: `at-${grant.person.sub}`,
          token_type: "Bearer",
          expires_in: 300,
          id_token: await idToken(grant.person, grant.nonce),
        });
      }
      case "/userinfo": {
        const sub = (request.headers.get("authorization") ?? "").replace("Bearer at-", "");
        const person = [...people.values()].find((p) => p.sub === sub);
        return person ? Response.json({ email_verified: true, ...person }) : new Response("unauthorized", { status: 401 });
      }
      default:
        return new Response("not found", { status: 404 });
    }
  });
  const people = new Map<string, Person>();

  return {
    requests,
    /** What the IdP does after the person signs in there: hands back a code for this authorize URL. */
    approve(authorizeUrl: string, person: Person): { code: string; state: string } {
      const url = new URL(authorizeUrl);
      const code = `code-${crypto.randomUUID()}`;
      people.set(person.sub, person);
      codes.set(code, { person, nonce: url.searchParams.get("nonce") ?? undefined });
      return { code, state: url.searchParams.get("state") ?? "" };
    },
    stop: () => spy.mockRestore(),
  };
}
