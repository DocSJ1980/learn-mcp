import { env } from "cloudflare:workers";
import { currentTraceId } from "./observability";
import { z } from "zod";
import { findMembership, ROLES, toRole } from "./memberships";
import { createTenantRouter } from "./tenant-router";

// Membership reads live in memberships.ts (no Workers imports, so auth.ts and
// the Better Auth CLI can load them); re-exported here for the rest of the code.
export { findMembership, listMemberships, ROLES, toRole, type Role } from "./memberships";

/**
 * The tenant module: the one place that decides who a request is for.
 *
 * It builds a TenantContext ({ orgId, userId, role, tier, requestId }) once per
 * /mcp request, from two trusted sources only:
 * - the verified access token, for the user (`sub`) and the company they chose
 *   when they connected (`org_id`). A token speaks for one company for its
 *   whole life; to work in another company the person connects again.
 * - the tenants catalog in the shared Neon database, through the tenant router,
 *   for the company's isolation tier (src/tenant-router.ts), and
 * - the membership table in D1, for whether they still belong to that company
 *   and what their role is right now. Read on every request, so a removed
 *   member or a demoted admin loses access on their next call, not when their
 *   token runs out.
 * Membership decides which company's data a call may touch; the role decides
 * what the call may do there.
 *
 * No tool, resource or prompt ever takes a company or user ID as input. Every
 * key, object name and background message that belongs to a company is built
 * here too (tenantKey, tenantObjectName, tenantEnvelope), so the company always
 * comes first and always comes from the context.
 */

/** shared: shared tables with row-level security. enterprise: the company's own Neon database (TENANCY.md). */
export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];

// Better Auth ids are URL-safe random strings. Refusing ":" keeps a company or
// user id from ever forging extra segments in a key such as org:<orgId>:settings.
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "not an id");

export const TenantContextSchema = z.strictObject({
  orgId: Id,
  userId: Id,
  role: z.enum(ROLES),
  tier: z.enum(TIERS),
  /** One id per /mcp request, carried into logs and background work so they can be traced back. */
  requestId: z.string().min(1).max(128),
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

/** Reads which tier a company is on. Production uses the tenant router's catalog lookup. */
export type TierLookup = (orgId: string) => Promise<Tier>;

/** The default: ask a fresh tenant router (one catalog read on the shared database). */
const catalogTier: TierLookup = async (orgId) => (await createTenantRouter(env).placement(orgId)).tier;

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: string };

const NOT_A_MEMBER = "You are no longer a member of the company you connected with. Reconnect the server.";

/** Builds the context for a user and company, re-checking membership and reading the current role. */
async function contextFor(
  db: D1Database,
  userId: string,
  orgId: string,
  requestId: string,
  tierOf: TierLookup,
): Promise<TenantResult> {
  const membership = await findMembership(db, userId, orgId);
  // Membership first: a non-member's company is never looked up in the catalog.
  if (!membership) return { ok: false, reason: NOT_A_MEMBER };
  const parsed = TenantContextSchema.safeParse({
    orgId,
    userId,
    role: toRole(membership.role),
    tier: await tierOf(orgId),
    requestId,
  });
  if (!parsed.success) return { ok: false, reason: "The access token's user or company is not valid. Reconnect the server." };
  return { ok: true, tenant: parsed.data };
}

/**
 * Turns verified token claims into a tenant context, re-checking membership in
 * D1. The token proves who the user is and which company they picked; it can be
 * up to an hour old, so it can't prove they are still a member or still an admin.
 */
export async function resolveTenant(
  db: D1Database,
  claims: Record<string, unknown>,
  requestId: string = crypto.randomUUID(),
  tierOf: TierLookup = catalogTier,
): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId || !orgId) return { ok: false, reason: "The access token has no user or company. Reconnect the server." };
  return contextFor(db, userId, orgId, requestId, tierOf);
}

/** True if the caller's current role (read from D1 on this request) is admin. */
export const isAdmin = (ctx: TenantContext): boolean => ctx.role === "admin";

// ---------------------------------------------------------------------------
// Tenant-scoped names. Every store and message that belongs to a company is
// named with these, never with a hand-built string, so the company is always
// the first segment and always the one from the verified context.
// ---------------------------------------------------------------------------

// A key part is one segment: no ":" (it would fake a deeper key), no spaces.
const KEY_PART = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * A Workers KV key (or cache key, or log field) for the caller's company:
 * tenantKey(ctx, "settings") → "org:<orgId>:settings".
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const orgId = Id.parse(ctx.orgId);
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company, e.g. tenantKey(ctx, \"settings\").");
  for (const part of parts) {
    if (!KEY_PART.test(part)) throw new Error(`tenantKey part ${JSON.stringify(part)} is not allowed: use letters, digits, ".", "_" or "-".`);
  }
  return ["org", orgId, ...parts].join(":");
}

/**
 * A Durable Object name for the caller: "org:<orgId>:user:<userId>" for
 * per-person state (drafts, rate limits), or "org:<orgId>" for company-wide
 * state. Always from the verified context, never from tool input.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const orgId = Id.parse(ctx.orgId);
  return scope === "company" ? `org:${orgId}` : `org:${orgId}:user:${Id.parse(ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries about who
 * started it. Deliberately not the role or tier: those can change before the
 * work runs, so the handler reads them again (resolveEnvelope) instead of
 * trusting a copy.
 */
export const TenantEnvelopeSchema = z.strictObject({
  orgId: Id,
  userId: Id,
  requestId: z.string().min(1).max(128),
  // Step 17: the trace of the request that started the work, so the consumer's
  // or Workflow's spans can be matched to it (OBSERVABILITY.md). Ids only.
  traceId: z.string().regex(/^[0-9a-f]{32}$/).optional(),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  const traceId = currentTraceId();
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, ...(traceId ? { traceId } : {}) };
}

/**
 * For background handlers: checks an envelope's shape, then re-checks that the
 * user is still a member and reads their role now, right before the work acts.
 * A removed member's queued work stops here.
 */
export async function resolveEnvelope(
  db: D1Database,
  envelope: unknown,
  tierOf: TierLookup = catalogTier,
): Promise<TenantResult> {
  const parsed = TenantEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) return { ok: false, reason: "The message has no valid company, user and request id." };
  return contextFor(db, parsed.data.userId, parsed.data.orgId, parsed.data.requestId, tierOf);
}
