import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant, type Tenant } from "../src/tenant";
import { addMember, callToolAs, removeMember, sendAs, signUp, text } from "./helpers";

/**
 * Tenant isolation: one user's notes are invisible to everyone else, in their
 * own company and in any other one, through every tool and resource. And roles
 * are enforced on the server, from the membership table.
 */

// Three people: Alice (admin) and Amir (member) in Company A, Bilal (admin) in Company B.
const alice: Tenant = { userId: "u_alice", orgId: "o_company_a", role: "admin" };
const amir: Tenant = { userId: "u_amir", orgId: "o_company_a", role: "member" };
const bilal: Tenant = { userId: "u_bilal", orgId: "o_company_b", role: "admin" };
// Alice again, but connected through a different company she also belongs to.
const aliceInB: Tenant = { userId: "u_alice", orgId: "o_company_b", role: "member" };

async function aliceNote(): Promise<string> {
  const result = await callToolAs(alice, "create_note", {
    account: "Karachi Foods",
    category: "call",
    body: "Alice's private note: discount of 12% agreed.",
  });
  expect(result.isError).toBeFalsy();
  return result.structuredContent.note.id as string;
}

describe("notes are scoped to one user in one company", () => {
  for (const [label, other] of [
    ["another company", bilal],
    ["a colleague in the same company", amir],
    ["the same user in another company", aliceInB],
  ] as const) {
    it(`${label} can't get, list, delete or read Alice's note as a resource`, async () => {
      const id = await aliceNote();

      const got = await callToolAs(other, "get_note", { id });
      expect(got.isError).toBe(true);
      // The same answer as for a note that doesn't exist, so nothing leaks.
      expect(text(got)).toContain(`No note has the id ${id}`);
      expect(text(got)).not.toContain("12%");

      const listed = await callToolAs(other, "list_notes", { limit: 50 });
      expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);

      const deleted = await callToolAs(other, "delete_note", { id });
      expect(deleted.isError).toBe(true);

      const resources = await sendAs(other, "resources/list", {});
      expect(JSON.stringify(resources.result)).not.toContain(id);

      const read = await sendAs(other, "resources/read", { uri: `note://${id}` });
      expect(read.error).toBeDefined();
      expect(JSON.stringify(read)).not.toContain("12%");

      // And the note is still there for Alice, untouched.
      const mine = await callToolAs(alice, "get_note", { id });
      expect(text(mine)).toContain("12%");
    });
  }

  it("writes every note under org:<orgId>:user:<userId>:note:<id> in KV", async () => {
    const id = await aliceNote();
    const keys = await env.NOTES.list({ prefix: `org:${alice.orgId}:user:${alice.userId}:note:` });
    expect(keys.keys.map((k) => k.name)).toContain(`org:${alice.orgId}:user:${alice.userId}:note:${id}`);
  });

  it("refuses to build a key from an ID containing the separator", async () => {
    const sneaky: Tenant = { userId: "u_x:note", orgId: "o_company_a", role: "admin" };
    const result = await callToolAs(sneaky, "list_notes", {});
    expect(result.isError).toBe(true);
  });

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
