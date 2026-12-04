import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { findMembership, listMemberships } from "./tenant";

/**
 * Better Auth is our OAuth authorization server. Claude and ChatGPT send people
 * here to sign in when they add the connector, and get back an access token
 * that they send on every /mcp request.
 *
 * Auth data (users, sessions, companies, members, OAuth clients, consents and
 * signing keys) lives in D1. Notes stay in KV.
 */

// Sign-in, company choice and consent pages, served by this Worker (pages.ts).
export const PAGES = { signIn: "/sign-in", chooseCompany: "/choose-company", consent: "/consent" } as const;

// The claim that carries the chosen company inside the access token.
export const ORG_CLAIM = "org_id";

export function mcpResource(env: Env): string {
  return `${env.BETTER_AUTH_URL}/mcp`;
}

function build(env: Env) {
  const db = env.DB;
  const auth = betterAuth({
    appName: "Stockroom sales",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth recognises a D1 binding and talks to it directly.
    database: db,
    // The jwt plugin's own /token endpoint hands out session JWTs. MCP clients
    // must use /oauth2/token instead, so switch the other one off.
    disabledPaths: ["/token"],
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // Counted in D1, not in memory: each request may reach a different copy of
    // the Worker, so an in-memory counter would never add up.
    rateLimit: {
      enabled: true,
      storage: "database",
      // Open client registration (DCR) needs no sign-in, so cap it hard: a real
      // client registers once, and Claude and ChatGPT both use CIMD anyway.
      customRules: { "/oauth2/register": { window: 60, max: 5 } },
    },
    // Rate limits are counted per client IP. On Cloudflare the real one is in
    // cf-connecting-ip, which the client can't set; x-forwarded-for can be forged.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    databaseHooks: {
      user: {
        create: {
          // Every new user gets a personal company and is its admin, so nobody
          // is ever signed in without a tenant.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email.split("@")[0]}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Start each session in the user's first company. If they belong to
          // more than one, the choose-company page lets them switch before
          // the token is issued.
          before: async (session) => {
            const [first] = await listMemberships(db, session.userId);
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },
    plugins: [
      // Companies (tenants), members and roles. A company's creator is its
      // admin; people added later are members unless an admin says otherwise.
      organization({ creatorRole: "admin" }),
      // Signs access tokens as JWTs and publishes the public keys at /jwks.
      jwt({ disableSettingJwtHeader: true }),
      // Better Auth as the OAuth server for an MCP server. Every token it issues
      // is bound to `resource` (its audience), and it serves
      // /.well-known/oauth-protected-resource so clients can find us after a 401.
      mcp({
        resource: mcpResource(env),
        // Seed this server's resource row once per Worker copy, not on every
        // request, since we build Better Auth per request (see getAuth).
        resourceSeedScope: "process",
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,
        // Client registration. CIMD (the cimd() plugin below) is the preferred
        // way in the 2026-07-28 spec. Dynamic Client Registration stays on as
        // the fallback the spec still allows, for clients that haven't moved
        // to CIMD. It must be unauthenticated, because the AI app registers
        // before anyone has signed in. Clients only ever get our own scopes and
        // can only be issued tokens for this resource.
        allowDynamicClientRegistration: true,
        // Only the grants an MCP client needs. No client_credentials: every
        // token must belong to a signed-in person in a company.
        grantTypes: ["authorization_code", "refresh_token"],
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // After sign-in and before consent: make sure a company is chosen.
        postLogin: {
          page: PAGES.chooseCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const { memberships, active } = await companyChoice(db, user.id, session);
            // Someone in exactly one company has nothing to choose.
            if (!active) return memberships.length !== 1;
            // isContinuation means they came back from the page, and we have
            // just checked that the company they chose is really theirs.
            if (isContinuation) return false;
            return memberships.length > 1;
          },
          // Consent is stored per company, and this value reaches
          // customAccessTokenClaims below as `referenceId`.
          consentReferenceId: async ({ user, session }) => {
            const { memberships, active } = await companyChoice(db, user.id, session);
            const chosen = active ?? (memberships.length === 1 ? memberships[0]!.organizationId : null);
            if (!chosen) throw new APIError("FORBIDDEN", { message: "Choose one of your companies before connecting." });
            return chosen;
          },
        },
        // Put the chosen company into the signed token. It runs again on every
        // refresh, so someone removed from the company can't refresh their way
        // back in. The role is NOT put in the token: /mcp looks it up on every
        // request instead, so a demotion takes effect on the next call.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId || !(await findMembership(db, user.id, referenceId))) {
            throw new APIError("FORBIDDEN", { message: "You are no longer a member of this company." });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),
      // Client ID Metadata Documents: the AI app's client_id is an https URL
      // describing it, so no registration step is needed.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        onClientCreated: ({ client }) => {
          console.log(JSON.stringify({ event: "oauth_client_registered", method: "cimd", client_id: client.clientId }));
        },
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof build>;

/**
 * The user's memberships, and the session's active company if (and only if)
 * the user really belongs to it. A sign-up session can start without an active
 * company, because the personal company is created just after the session.
 */
async function companyChoice(db: D1Database, userId: string, session: Record<string, unknown>) {
  const memberships = await listMemberships(db, userId);
  const requested = typeof session.activeOrganizationId === "string" ? session.activeOrganizationId : null;
  const active = requested && memberships.some((m) => m.organizationId === requested) ? requested : null;
  return { memberships, active };
}

/**
 * A new Better Auth instance for each request. Better Auth starts async work
 * when it is created, and the Workers runtime won't let one request wait on a
 * promise another request created, so the instance can't be shared. Building
 * it is cheap, and it holds no user data anyway: users, sessions and tokens
 * all live in D1.
 */
export function getAuth(env: Env): Auth {
  return build(env);
}
