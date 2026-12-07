/**
 * Membership reads from the auth database (D1). Kept apart from tenant.ts so
 * auth.ts (and the Better Auth schema CLI, which runs in Node) can use them
 * without loading the Workers runtime.
 */

export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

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

