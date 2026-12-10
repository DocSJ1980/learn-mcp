import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { COMPARISON_NAMES } from "../src/compare-designs";
import { QUESTION_NAMES } from "../src/business-questions";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { addMember, callToolAs, removeMember, sendAs, signUp, text } from "./helpers";

/**
 * Tenant isolation at the auth layer: tools never take a company or user ID,
 * and roles are enforced on the server, from the membership table. The
 * business-data isolation tests are in data-matrix.test.ts, and step 07's
 * cross-tenant suite goes in test/tenancy/.
 */

const alice: TenantContext = { userId: "u_alice", orgId: "o_company_a", role: "admin", tier: "shared", requestId: "req_test" };

describe("tools take no company or user ID", () => {
  it("has no tool argument that takes a company or user ID", async () => {
    const { result } = await sendAs(alice, "tools/list", {});
    for (const tool of result!.tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props.filter((p) => /org|company|tenant|user/i.test(p))).toEqual([]);
    }
  });
});

// A valid call for every tool, so the only thing wrong is the extra argument.
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  add_to_draft: { customer_id: 1 },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  list_company_members: {},
  describe_schema: {},
  answer_business_question: { question: QUESTION_NAMES[0] },
  list_orders: {},
  get_sales_summary: { group_by: "month" },
  open_order_form: {},
  look_up_ids: { customer: "Mart", product: "Rice" },
  create_order: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] },
  compare_designs: { question: COMPARISON_NAMES[0] },
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "PKR" },
  update_company_playbook: { monthly_order_target: 5 },
  invite_member: { email: "someone@example.test" },
  remove_member: { email: "someone@example.test" },
  search_sales_policy: { question: "Can I give a new customer 15% off?" },
  find_products: { query: "something for washing clothes" },
  add_policy_document: { document_id: "test-doc", content: "# Test\n\n1. A rule." },
  bulk_import_orders: { csv: "order_ref,order_date,customer,product_code,quantity\nINV-1,2025-01-02,Al-Noor Mart,SR-1001,1" },
  get_import_status: {},
  start_sales_report: { year: 2025 },
  generate_sales_report: { year: 2025 },
  get_report_status: {},
  approve_report: { report_id: "rpt_00000000000000000000000000000000" },
  confirm_sales_report: { report_id: "rpt_00000000000000000000000000000000", build: true },
  cancel_sales_report: { report_id: "rpt_00000000000000000000000000000000" },
  list_recent_events: {},
};

describe("a tool argument that names another company is refused, never used", () => {
  it("covers every tool the server lists", async () => {
    const { result } = await sendAs(alice, "tools/list", {});
    expect(result!.tools.map((t: { name: string }) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());
  });

  it("publishes no regex that only a Unicode-aware engine can read", async () => {
    const { result } = await sendAs(alice, "tools/list", {});
    expect(JSON.stringify(result!.tools)).not.toMatch(/\\\\[pP]\{/);
  });

  it("publishes strict input schemas, so the model is told extra arguments are not allowed", async () => {
    const { result } = await sendAs(alice, "tools/list", {});
    for (const tool of result!.tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
  });

  for (const [tool, args] of Object.entries(VALID_ARGS)) {
    for (const extra of [{ org_id: "o_company_b" }, { company_id: "o_company_b" }, { user_id: "u_bilal" }, { tenant: "o_company_b" }]) {
      it(`${tool} refuses ${Object.keys(extra)[0]}`, async () => {
        const result = await callToolAs(alice, tool, { ...args, ...extra });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/Input validation error/i);
        expect(text(result)).toContain(Object.keys(extra)[0]);
      });
    }
  }
});

describe("roles are checked on the server against the membership table", () => {
  it("lets an admin list their own company's members, and only those", async () => {
    const admin = await signUp("Alice");
    const member = await signUp("Amir");
    const outsider = await signUp("Bilal");
    await addMember(admin.personalOrgId, member.userId, "member");

    const resolved = await resolveTenant(env.DB, { sub: admin.userId, org_id: admin.personalOrgId });
    expect(resolved).toMatchObject({ ok: true, tenant: { role: "admin" } });
    if (!resolved.ok) return;

    const result = await callToolAs(resolved.tenant, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    const emails = result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails.sort()).toEqual([admin.email, member.email].sort());
    expect(emails).not.toContain(outsider.email);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const admin = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(admin.personalOrgId, member.userId, "member");

    const resolved = await resolveTenant(env.DB, { sub: member.userId, org_id: admin.personalOrgId });
    expect(resolved).toMatchObject({ ok: true, tenant: { role: "member" } });
    if (!resolved.ok) return;

    const result = await callToolAs(resolved.tenant, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^403 Forbidden/);
    expect(text(result)).not.toContain(admin.email);
  });

  it("drops a removed member on their next request, even with a valid token", async () => {
    const admin = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(admin.personalOrgId, member.userId, "member");
    const claims = { sub: member.userId, org_id: admin.personalOrgId };
    expect((await resolveTenant(env.DB, claims)).ok).toBe(true);

    await removeMember(admin.personalOrgId, member.userId);
    expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: false });
  });

  it("sees a demotion on the next request", async () => {
    const owner = await signUp("Alice");
    const second = await signUp("Sana");
    await addMember(owner.personalOrgId, second.userId, "admin");
    const claims = { sub: second.userId, org_id: owner.personalOrgId };
    expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: true, tenant: { role: "admin" } });

    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(second.userId, owner.personalOrgId)
      .run();
    expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: true, tenant: { role: "member" } });
  });

  it("refuses an admin tool to a demoted admin on their next call", async () => {
    const owner = await signUp("Alice");
    const second = await signUp("Sana");
    await addMember(owner.personalOrgId, second.userId, "admin");
    const claims = { sub: second.userId, org_id: owner.personalOrgId };
    const before = await resolveTenant(env.DB, claims);
    if (!before.ok) throw new Error(before.reason);
    expect((await callToolAs(before.tenant, "list_company_members", {})).isError).toBeFalsy();

    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(second.userId, owner.personalOrgId)
      .run();
    const after = await resolveTenant(env.DB, claims);
    if (!after.ok) throw new Error(after.reason);
    const result = await callToolAs(after.tenant, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^403 Forbidden/);
    expect(text(result)).not.toContain(owner.email);
  });

  it("rejects a token naming a company the user never belonged to", async () => {
    const alice = await signUp("Alice");
    const bilal = await signUp("Bilal");
    expect(await resolveTenant(env.DB, { sub: alice.userId, org_id: bilal.personalOrgId })).toMatchObject({ ok: false });
  });

  it("gives every new user a personal company with them as admin", async () => {
    const user = await signUp("Nadia");
    const row = await env.DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.personalOrgId)
      .first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });
});
