import { z } from "zod";
import { toRole, ROLES } from "./tenant";

/**
 * Reads a company's member list from the auth database (D1).
 * The company ID always comes from the tenant context, never from tool input.
 */

export const MemberSchema = z.object({
  name: z.string(),
  email: z.string(),
  role: z.enum(ROLES),
  joined_at: z.string(),
});
export type Member = z.infer<typeof MemberSchema>;

// Enough for a small distributor's team; the reply says when there are more.
const MAX_MEMBERS = 100;

type Row = { name: string; email: string; role: string; createdAt: string | number };

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<{ members: Member[]; total: number; truncated: boolean }> {
  const [rows, count] = await db.batch([
    db
      .prepare(
        `SELECT u."name", u."email", m."role", m."createdAt"
           FROM "member" m JOIN "user" u ON u."id" = m."userId"
          WHERE m."organizationId" = ?
          ORDER BY m."createdAt", m."id"
          LIMIT ?`,
      )
      .bind(orgId, MAX_MEMBERS),
    db.prepare(`SELECT COUNT(*) AS n FROM "member" WHERE "organizationId" = ?`).bind(orgId),
  ]);
  const members = (rows?.results as Row[]).map((r) => ({
    name: r.name,
    email: r.email,
    role: toRole(r.role),
    joined_at: new Date(r.createdAt).toISOString(),
  }));
  const total = Number((count?.results[0] as { n: number } | undefined)?.n ?? members.length);
  return { members, total, truncated: total > members.length };
}
