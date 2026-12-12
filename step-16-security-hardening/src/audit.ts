import type { Db } from "./db";

/**
 * Step 16 (SECURITY.md R11): the audit log. One row per tool call, written by
 * the registerTool wrapper in server.ts in the caller's company under
 * row-level security (db/migrations/0021_audit_log.sql).
 *
 * What it records: user id, tool, time, outcome, a refusal code and the
 * duration. What it never records: arguments, results, names, emails, CSV
 * text, tokens or secrets.
 */

export const OUTCOMES = ["ok", "error", "forbidden", "rate_limited", "confirm_asked", "refused", "failed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type AuditEntry = {
  orgId: string;
  userId: string;
  requestId: string;
  tool: string;
  outcome: Outcome;
  detail: string | null;
  durationMs: number;
};

type ResultLike = {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text?: string }[];
  _meta?: Record<string, unknown>;
};

/** How a tool call ended, from its result alone. */
export function outcomeOf(result: unknown): { outcome: Outcome; detail: string | null } {
  const r = (result ?? {}) as ResultLike;
  if (r.resultType === "input_required" || r._meta?.["stockroom/confirmation"]) return { outcome: "confirm_asked", detail: null };
  const refused = r._meta?.["stockroom/refused"];
  if (typeof refused === "string") return { outcome: "refused", detail: refused };
  if (!r.isError) return { outcome: "ok", detail: null };
  const text = r.content?.[0]?.text ?? "";
  if (text.startsWith("RATE_LIMITED")) return { outcome: "rate_limited", detail: null };
  if (text.startsWith("403 Forbidden")) return { outcome: "forbidden", detail: null };
  return { outcome: "error", detail: null };
}

export async function recordAudit(sql: Db, e: AuditEntry): Promise<void> {
  await sql.query(
    "INSERT INTO audit_log (org_id, user_id, request_id, tool, outcome, detail, duration_ms) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [e.orgId, e.userId.slice(0, 64), e.requestId.slice(0, 64), e.tool, e.outcome, e.detail, Math.max(0, Math.round(e.durationMs))],
  );
}
