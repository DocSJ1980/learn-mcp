import { z } from "zod";
import type { Db } from "./db";
import type { TenantContext } from "./tenant";

/**
 * A company's sales playbook: what its admin wants every sales review to respect
 * (migration 0014). Stored as plain data. The only place it reaches the model is
 * the company-playbook skill, where renderPlaybookData quotes it.
 */

// One line of admin text: short, and no line breaks or control characters, so a
// value can't start a heading or a new paragraph of its own inside the skill.
// A refine, not a regex(): a regex is copied into the tool's JSON Schema as
// "pattern", and a client whose regex engine lacks \p{...} (ChatGPT's, we think:
// it refused to connect) can reject the whole tool list.
const Line = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((line) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line), "must be one line of plain text");

export const UpdatePlaybookInput = z.strictObject({
  monthly_revenue_target: z.number().min(0).max(1_000_000_000).nullable().optional().describe("Revenue target per month in PKR. null removes it."),
  monthly_order_target: z.number().int().min(0).max(100_000).nullable().optional().describe("Number of orders targeted per month. null removes it."),
  product_terms: z.array(Line).max(10).optional().describe("The company's product terms, one short line each (up to 10, 200 characters each). Replaces the whole list."),
  sign_off_steps: z.array(Line).max(8).optional().describe("Steps a review needs before it is final, one short line each (up to 8, 200 characters each). Replaces the whole list."),
});
export type UpdatePlaybookArgs = z.infer<typeof UpdatePlaybookInput>;

export const Playbook = z.object({
  monthly_revenue_target: z.number().nullable(),
  monthly_order_target: z.number().int().nullable(),
  product_terms: z.array(z.string()),
  sign_off_steps: z.array(z.string()),
});
export type Playbook = z.infer<typeof Playbook>;

export const EMPTY_PLAYBOOK: Playbook = { monthly_revenue_target: null, monthly_order_target: null, product_terms: [], sign_off_steps: [] };

const COLUMNS = "monthly_revenue_target::float8 AS monthly_revenue_target, monthly_order_target, product_terms, sign_off_steps";

/** Runs inside the tenant's transaction, so row-level security applies. */
export async function readPlaybook(db: Db, orgId: string): Promise<Playbook> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM company_playbooks WHERE org_id = $1`, [orgId]);
  return rows[0] ? Playbook.parse(rows[0]) : EMPTY_PLAYBOOK;
}

/** Saves the fields given and keeps the others, inside the tenant's read-write transaction. */
export async function savePlaybook(db: Db, ctx: TenantContext, args: UpdatePlaybookArgs): Promise<Playbook> {
  const next = { ...(await readPlaybook(db, ctx.orgId)) };
  if (args.monthly_revenue_target !== undefined) next.monthly_revenue_target = args.monthly_revenue_target;
  if (args.monthly_order_target !== undefined) next.monthly_order_target = args.monthly_order_target;
  if (args.product_terms !== undefined) next.product_terms = args.product_terms;
  if (args.sign_off_steps !== undefined) next.sign_off_steps = args.sign_off_steps;
  const { rows } = await db.query(
    `INSERT INTO company_playbooks (org_id, monthly_revenue_target, monthly_order_target, product_terms, sign_off_steps, updated_by)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
     ON CONFLICT (org_id) DO UPDATE SET
       monthly_revenue_target = $2, monthly_order_target = $3, product_terms = $4::jsonb,
       sign_off_steps = $5::jsonb, updated_by = $6, updated_at = now()
     RETURNING ${COLUMNS}`,
    [ctx.orgId, next.monthly_revenue_target, next.monthly_order_target, JSON.stringify(next.product_terms), JSON.stringify(next.sign_off_steps), ctx.userId],
  );
  return Playbook.parse(rows[0]);
}

// JSON.stringify keeps each value inside quotation marks, with any quote in it escaped.
const quoted = (lines: string[]) => (lines.length ? lines.map((line) => `> - ${JSON.stringify(line)}`) : ["> (none recorded)"]);

/** The data part of the skill: fixed headings written here, admin text only as quoted values. */
export function renderPlaybookData(p: Playbook): string {
  return [
    "### Sales targets (per month)",
    `> - Revenue (PKR): ${p.monthly_revenue_target ?? "(none recorded)"}`,
    `> - Orders: ${p.monthly_order_target ?? "(none recorded)"}`,
    "",
    "### Product terms",
    ...quoted(p.product_terms),
    "",
    "### Sign-off steps",
    ...quoted(p.sign_off_steps),
  ].join("\n");
}
