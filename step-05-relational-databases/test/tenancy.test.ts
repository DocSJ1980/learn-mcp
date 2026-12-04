import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant, type Tenant } from "../src/tenant";
import { addMember, callToolAs, removeMember, sendAs, signUp, text } from "./helpers";

/**
 * Tenant isolation at the auth layer: tools never take a company or user ID,
 * and roles are enforced on the server, from the membership table. The
 * business-data isolation tests arrive with the sales tables.
 */

const alice: Tenant = { userId: "u_alice", orgId: "o_company_a", role: "admin" };

describe("tools take no company or user ID", () => {
  it("has no tool argument that takes a company or user ID", async () => {
    const { result } = await sendAs(alice, "tools/list", {});
    for (const tool of result!.tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props.filter((p) => /org|company|tenant|user/i.test(p))).toEqual([]);
    }
  });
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
