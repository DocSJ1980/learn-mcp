import { z } from "zod";

/**
 * The tenant context: who is calling, for which company, with which role.
 *
 * It is built once per /mcp request from two trusted sources only:
 * - the verified access token, for the user (`sub`) and the company they chose
 *   when they connected (`org_id`), and
 * - the membership table in D1, for whether they still belong to that company
 *   and what their role is right now.
 * No tool, resource or prompt ever takes a company or user ID as input.
 */

export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export const TenantSchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(ROLES),
});
export type Tenant = z.infer<typeof TenantSchema>;

type MembershipRow = { organizationId: string; role: string };

/** Better Auth stores roles as a comma-separated string; owner counts as admin. */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

export async function listMemberships(db: D1Database, userId: string): Promise<MembershipRow[]> {
  const { results } = await db
    .prepare(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt", "id"`)
    .bind(userId)
    .all<MembershipRow>();
  return results;
}

export async function findMembership(db: D1Database, userId: string, orgId: string): Promise<MembershipRow | null> {
  return db
    .prepare(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(userId, orgId)
    .first<MembershipRow>();
}

export type TenantResult = { ok: true; tenant: Tenant } | { ok: false; reason: string };

/**
 * Turns verified token claims into a tenant, re-checking membership in D1.
 * The token proves who the user is and which company they picked; it can be up
 * to an hour old, so it can't prove they are still a member or still an admin.
 */
export async function resolveTenant(db: D1Database, claims: Record<string, unknown>): Promise<TenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId || !orgId) return { ok: false, reason: "The access token has no user or company. Reconnect the server." };
  const membership = await findMembership(db, userId, orgId);
  if (!membership) {
    return { ok: false, reason: "You are no longer a member of the company you connected with. Reconnect the server." };
  }
  return { ok: true, tenant: { userId, orgId, role: toRole(membership.role) } };
}

/**
 * Every KV key for a user's data starts with their company and user ID, so a
 * list() under this prefix can only ever return their own notes.
 * IDs from Better Auth are URL-safe, so they can't contain the ":" separator.
 */
export function userKeyPrefix(tenant: Tenant): string {
  // Refuse rather than build an ambiguous key if an ID ever held the separator.
  if (tenant.orgId.includes(":") || tenant.userId.includes(":")) throw new Error("IDs may not contain ':'");
  return `org:${tenant.orgId}:user:${tenant.userId}:`;
}
