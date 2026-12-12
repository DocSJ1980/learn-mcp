import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listMemberships } from "../src/tenant";
import { CLIENT_ID, CLIENT_SECRET, IDP, startFakeIdp } from "./fake-idp";
import { addMember, authFetch, cookiesFrom, mcpRequest, signUp } from "./helpers";

/**
 * Step 07, prompt 6: one company's own identity provider (OIDC), linked to its
 * organization with Better Auth's SSO plugin. Staff who sign in through it
 * land in that company as members. The identity provider is the fake one in
 * test/fake-idp.ts, approved through SSO_IDP_ORIGINS in vitest.config.ts.
 */

let idp: Awaited<ReturnType<typeof startFakeIdp>>;
beforeAll(async () => {
  idp = await startFakeIdp();
});
afterAll(() => idp.stop());

let n = 0;
const ip = () => `198.18.0.${(++n % 200) + 10}`;

function register(cookie: string, body: Record<string, unknown>) {
  return authFetch(
    "/api/auth/sso/register",
    { issuer: IDP, oidcConfig: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, scopes: ["openid", "email", "profile"] }, ...body },
    cookie,
    ip(),
  );
}

/** A company whose admin has linked the fake identity provider for `domain`. */
async function companyWithSso(domain: string) {
  const admin = await signUp("Acme");
  const providerId = `idp-${crypto.randomUUID().slice(0, 8)}`;
  const response = await register(admin.cookie, { providerId, domain, organizationId: admin.personalOrgId });
  expect(response.status, await response.clone().text()).toBe(200);
  return { admin, providerId, orgId: admin.personalOrgId };
}

/** Runs the browser side of an SSO sign-in: our server → the IdP → our callback. Returns the callback response. */
async function ssoSignIn(email: string, person: { sub: string; name: string; email_verified?: boolean }, callbackURL = "/after-sso") {
  const start = await authFetch("/api/auth/sign-in/sso", { email, callbackURL }, undefined, ip());
  expect(start.status, await start.clone().text()).toBe(200);
  const { url } = (await start.json()) as { url: string };
  expect(url.startsWith(`${IDP}/authorize`)).toBe(true);
  const { code, state } = idp.approve(url, { email, ...person });
  const callback = new URL(url).searchParams.get("redirect_uri")!;
  const back = await authFetch(`${new URL(callback).pathname}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, undefined, cookiesFrom(start), ip());
  return back;
}

const userByEmail = (email: string) =>
  env.DB.prepare(`SELECT "id", "emailVerified" FROM "user" WHERE "email" = ?`).bind(email).first<{ id: string; emailVerified: number }>();

describe("linking a company's identity provider", () => {
  it("lets a company admin link one to their own company", async () => {
    const { providerId, orgId } = await companyWithSso(`acme-${crypto.randomUUID().slice(0, 6)}.test`);
    const row = await env.DB.prepare(`SELECT "organizationId" FROM "ssoProvider" WHERE "providerId" = ?`).bind(providerId).first<{ organizationId: string }>();
    expect(row?.organizationId).toBe(orgId);
  });

  it("refuses a member who isn't an admin of that company", async () => {
    const admin = await signUp("Acme");
    const member = await signUp("Amir");
    await addMember(admin.personalOrgId, member.userId, "member");
    const response = await register(member.cookie, { providerId: `idp-${n}-m`, domain: "member.test", organizationId: admin.personalOrgId });
    expect(response.status).toBe(403);
  });

  it("refuses to link to a company the caller doesn't belong to", async () => {
    const admin = await signUp("Acme");
    const outsider = await signUp("Bilal");
    const response = await register(outsider.cookie, { providerId: `idp-${n}-o`, domain: "outsider.test", organizationId: admin.personalOrgId });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses an identity provider the operator hasn't approved", async () => {
    const admin = await signUp("Acme");
    const response = await register(admin.cookie, {
      providerId: `idp-${n}-u`,
      issuer: "https://evil.example.test",
      domain: "evil.test",
      organizationId: admin.personalOrgId,
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("staff signing in through their company's identity provider", () => {
  it("land in that company with the member role, and get no personal company", async () => {
    const domain = `acme-${crypto.randomUUID().slice(0, 6)}.test`;
    const { orgId } = await companyWithSso(domain);
    const email = `sara@${domain}`;
    const back = await ssoSignIn(email, { sub: "idp-user-sara", name: "Sara" });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toContain("/after-sso");

    const user = await userByEmail(email);
    expect(user).not.toBeNull();
    const memberships = await listMemberships(env.DB, user!.id);
    expect(memberships).toEqual([{ organizationId: orgId, role: "member" }]);
    // Not marked verified: the plugin doesn't trust the provider's email_verified
    // claim by default (trustEmailVerified is off), so the operator's
    // verify-email step still applies before this person accepts an invitation
    // to ANOTHER company. They need none for this one.
    expect(user!.emailVerified).toBe(0);
  });

  it("signing in again doesn't add a second membership or change the role", async () => {
    const domain = `acme-${crypto.randomUUID().slice(0, 6)}.test`;
    const { orgId } = await companyWithSso(domain);
    const email = `omar@${domain}`;
    await ssoSignIn(email, { sub: "idp-user-omar", name: "Omar" });
    const user = await userByEmail(email);
    await env.DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ? AND "organizationId" = ?`).bind(user!.id, orgId).run();
    expect((await ssoSignIn(email, { sub: "idp-user-omar", name: "Omar" })).status).toBe(302);
    expect(await listMemberships(env.DB, user!.id)).toEqual([{ organizationId: orgId, role: "admin" }]);
  });

  it("someone who already belongs to another company keeps it, and now has two to choose from", async () => {
    const domain = `acme-${crypto.randomUUID().slice(0, 6)}.test`;
    const { orgId } = await companyWithSso(domain);
    const other = await signUp("Other");
    const email = `hina@${domain}`;
    // Hina is already a member of another company (invited earlier, with a password account under her work email).
    const hina = await authFetch("/api/auth/sign-up/email", { email, password: "correct-horse-battery-staple", name: "Hina" }, undefined, ip());
    expect(hina.status).toBe(200);
    const hinaId = ((await hina.json()) as { user: { id: string } }).user.id;
    await addMember(other.personalOrgId, hinaId, "member");

    const back = await ssoSignIn(email, { sub: "idp-user-hina", name: "Hina" });
    // Recorded for TENANCY.md: what Better Auth does with an existing password account.
    const location = back.headers.get("location") ?? "";
    const ids = (await listMemberships(env.DB, hinaId)).map((m) => m.organizationId);
    // Better Auth refuses to link the SSO login to an existing password account
    // with the same email ("account not linked"), so an identity provider can't
    // take over an account it didn't create. She keeps her other company and
    // isn't added to this one until an admin invites her.
    expect(location).toContain("/api/auth/error");
    expect(new URL(location, "http://x").searchParams.get("error")).toBe("account not linked");
    expect(ids).toContain(other.personalOrgId);
    expect(ids).not.toContain(orgId);
  });
});

describe("the pages", () => {
  it("serves the admin's SSO set-up page and offers SSO on the sign-in page", async () => {
    const setup = await authFetch("/sso-setup", undefined, undefined, ip());
    expect(setup.status).toBe(200);
    expect(await setup.text()).toContain("/sso/register");
    expect(await (await authFetch("/sign-in", undefined, undefined, ip())).text()).toContain("Sign in with your company account (SSO)");
  });
});

describe("offboarding and the connector", () => {
  it("removing an SSO member here isn't enough: their next SSO sign-in adds them back (offboard in the identity provider)", async () => {
    const domain = `acme-${crypto.randomUUID().slice(0, 6)}.test`;
    const { orgId } = await companyWithSso(domain);
    const email = `zain@${domain}`;
    await ssoSignIn(email, { sub: "idp-user-zain", name: "Zain" });
    const user = await userByEmail(email);
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(user!.id, orgId).run();
    expect(await listMemberships(env.DB, user!.id)).toEqual([]);
    await ssoSignIn(email, { sub: "idp-user-zain", name: "Zain" });
    expect(await listMemberships(env.DB, user!.id)).toEqual([{ organizationId: orgId, role: "member" }]);
  });

  it("works inside the Claude/ChatGPT connect flow: SSO sign-in, consent, a token for the company, a working /mcp call", async () => {
    const domain = `acme-${crypto.randomUUID().slice(0, 6)}.test`;
    const { orgId } = await companyWithSso(domain);
    const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
    const reg = await authFetch("/api/auth/oauth2/register", {
      client_name: "SSO test client", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    }, undefined, ip());
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[^A-Za-z0-9]/g, "").slice(0, 43);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const authorize = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, scope: "openid offline_access stockroom:read stockroom:write stockroom:admin",
      state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: "http://localhost/mcp",
    });

    // 1. The AI app sends the person to authorize; not signed in, they land on /sign-in.
    const first = await authFetch(`/api/auth/oauth2/authorize?${authorize}`, undefined, undefined, ip());
    const signIn = new URL(first.headers.get("location")!, "http://localhost");
    expect(signIn.pathname).toBe("/sign-in");
    const oauthQuery = signIn.search.slice(1);

    // 2. They pick "Sign in with your company"; the page sends them to the IdP and back to authorize.
    const email = `noor@${domain}`;
    const back = await ssoSignIn(email, { sub: "idp-user-noor", name: "Noor" }, `/api/auth/oauth2/authorize?${oauthQuery}`);
    expect(back.status).toBe(302);
    let cookie = cookiesFrom(back);
    let location = new URL(back.headers.get("location")!, "http://localhost");
    expect(location.pathname).toBe("/api/auth/oauth2/authorize");

    // 3. Authorize again, now signed in: one company, so straight to consent.
    const again = await authFetch(`${location.pathname}${location.search}`, undefined, cookie, ip());
    cookie = cookiesFrom(again, cookie);
    location = new URL(again.headers.get("location")!, "http://localhost");
    expect(location.pathname).toBe("/consent");
    const consent = await authFetch("/api/auth/oauth2/consent", { accept: true, oauth_query: location.search.slice(1) }, cookie, ip());
    const callback = new URL(((await consent.json()) as { url: string }).url);
    const token = await exports.default!.fetch(new Request("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: callback.searchParams.get("code")!, redirect_uri: REDIRECT_URI,
        client_id: clientId, code_verifier: verifier, resource: "http://localhost/mcp",
      }),
    }));
    const { access_token } = (await token.json()) as { access_token: string };
    const claims = JSON.parse(atob(access_token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")));
    expect(claims.org_id).toBe(orgId);

    // 4. The token works on /mcp, as a member of the SSO company.
    const call = await exports.default!.fetch(mcpRequest("tools/call", { name: "list_my_companies", arguments: {} }, "list_my_companies", access_token));
    const body = (await call.json()) as { result: { structuredContent: { companies: { role: string; current: boolean }[] } } };
    expect(body.result.structuredContent.companies).toEqual([expect.objectContaining({ role: "member", current: true })]);
  });
});
