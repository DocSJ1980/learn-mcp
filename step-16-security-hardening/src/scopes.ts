import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

/**
 * Step 16: OAuth scopes per tool (SECURITY.md, R5).
 *
 * Two independent guards decide what a call may do (book 18.4 and 18.7):
 *
 * 1. The token's scopes: what the person agreed, on the consent page, that
 *    this app (Claude or ChatGPT) may do for them. Checked before any tool code
 *    runs, by MCP SDK v2's requireScopes: a token without the tool's scope gets
 *    HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope",
 *    scope="…"`, so the client can ask for more (step-up). requireScopes only
 *    compares the token's `scope` claim with the list it was given. It knows
 *    nothing about companies, roles or membership.
 * 2. The person's role in the company, read from D1 on every request
 *    (tenant.ts) and checked again inside each admin tool (isAdmin). That is the
 *    part requireScopes leaves to us: a member whose token carries
 *    stockroom:admin is still refused every admin tool, and an admin whose
 *    token lacks it is refused before the tool runs.
 *
 * Every tool must be listed here: buildServer refuses to register one that
 * isn't (fail closed), and a test checks the list against tools/list.
 */
export const SCOPES = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;

export type StockroomScope = (typeof SCOPES)[keyof typeof SCOPES];

/** Every scope this server defines, in the order the consent page shows them. */
export const STOCKROOM_SCOPES: readonly StockroomScope[] = [SCOPES.read, SCOPES.write, SCOPES.admin];

/** What each scope means, in words a person can approve on the consent page. */
export const SCOPE_DESCRIPTIONS: Record<StockroomScope, string> = {
  "stockroom:read": "read your company's sales data, settings and policies",
  "stockroom:write": "record orders and drafts, and start or stop sales reports",
  "stockroom:admin": "use admin tools (settings, members, imports, policies, approvals) if you are an admin",
};

/** The one scope each tool needs. Admin tools also need the admin role in D1. */
export const TOOL_SCOPES: Record<string, StockroomScope> = {
  // Reads
  list_orders: SCOPES.read,
  get_sales_summary: SCOPES.read,
  open_order_form: SCOPES.read,
  answer_business_question: SCOPES.read,
  look_up_ids: SCOPES.read,
  describe_schema: SCOPES.read,
  compare_designs: SCOPES.read,
  get_import_status: SCOPES.read,
  get_report_status: SCOPES.read,
  list_recent_events: SCOPES.read,
  view_draft: SCOPES.read,
  list_my_companies: SCOPES.read,
  get_company_settings: SCOPES.read,
  search_sales_policy: SCOPES.read,
  find_products: SCOPES.read,
  // Writes any member may make
  create_order: SCOPES.write,
  add_to_draft: SCOPES.write,
  clear_draft: SCOPES.write,
  submit_draft: SCOPES.write,
  generate_sales_report: SCOPES.write,
  start_sales_report: SCOPES.write,
  confirm_sales_report: SCOPES.write,
  cancel_sales_report: SCOPES.write,
  // Admin tools (the role check in the tool is the second guard)
  list_company_members: SCOPES.admin,
  bulk_import_orders: SCOPES.admin,
  approve_report: SCOPES.admin,
  update_company_settings: SCOPES.admin,
  update_company_playbook: SCOPES.admin,
  invite_member: SCOPES.admin,
  remove_member: SCOPES.admin,
  add_policy_document: SCOPES.admin,
  load_sample_data: SCOPES.admin,
};

export class UnknownToolScopeError extends Error {
  constructor(tool: string) {
    super(`Tool "${tool}" has no scope in TOOL_SCOPES (src/scopes.ts). Add one before registering it.`);
    this.name = "UnknownToolScopeError";
  }
}

/** The SDK's scope check for one tool. Throws for a tool with no entry, so a new tool can't ship unscoped. */
export function scopeChallengeFor(tool: string): ScopeChallengeHandler {
  const scope = TOOL_SCOPES[tool];
  if (!scope) throw new UnknownToolScopeError(tool);
  return requireScopes(scope);
}

/** The scopes in a verified token's `scope` claim (space-separated, RFC 6749). */
export function scopesFromClaim(scope: unknown): string[] {
  return typeof scope === "string" ? scope.split(" ").filter(Boolean) : [];
}
