import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, forTenant } from "../src/db";
import { resolveTenant, tenantKey, type TenantContext } from "../src/tenant";
import { addMember, authFetch, callToolAs, cookiesFrom, signUp, text } from "./helpers";

/**
 * Step 07, prompt 5: list_my_companies, company settings (Neon + KV cache) and
 * the member tools (invite through Better Auth's adapter, accept on the page,
 * remove).
 */

let sharedOwner: Client;
let retailerOwner: Client;
beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));

async function contextOf(userId: string, orgId: string): Promise<TenantContext> {
  const result = await resolveTenant(env.DB, { sub: userId, org_id: orgId });
  if (!result.ok) throw new Error(result.reason);
  return result.tenant;
}

/** A company with an admin (its creator) and a member. */
async function company(label: string) {
  const admin = await signUp(`${label}Admin`);
  const member = await signUp(`${label}Member`);
  await addMember(admin.personalOrgId, member.userId, "member");
  return {
    orgId: admin.personalOrgId,
    admin,
    member,
    asAdmin: await contextOf(admin.userId, admin.personalOrgId),
    asMember: await contextOf(member.userId, admin.personalOrgId),
  };
}

const settingsRows = async (client: Client, orgId: string) =>
  (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [orgId])).rows[0]!.n;

describe("list_my_companies", () => {
  it("lists every company the user belongs to, marks this connection's, and says to reconnect to switch", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asMember, "list_my_companies", {});
    expect(result.isError, text(result)).toBeFalsy();
    const companies = result.structuredContent.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2); // the member's own personal company and Alpha's
    expect(companies.filter((c) => c.current)).toEqual([{ name: "AlphaAdmin's company", role: "member", current: true }]);
    expect(text(result)).toMatch(/reconnect/i);
    expect(text(result)).toMatch(/No tool can switch/);
  });

  it("never lists a company the user doesn't belong to", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    const result = await callToolAs(a.asAdmin, "list_my_companies", {});
    expect(JSON.stringify(result.structuredContent)).not.toContain("Beta");
    expect(text(result)).not.toContain(b.orgId);
  });
});

describe("company settings", () => {
  it("a company that never saved settings reads the defaults", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asMember, "get_company_settings", {});
    expect(result.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, large_order_threshold: 0, monthly_sales_target: 100000, source: "default" });
  });

  it("refuses a member with a 403 and saves nothing", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asMember, "update_company_settings", { large_order_threshold: 5000 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^403 Forbidden/);
    expect(await settingsRows(sharedOwner, a.orgId)).toBe(0);
  });

  it("an admin's update keeps the fields it didn't send, and every member then reads the new values", async () => {
    const a = await company("Alpha");
    expect((await callToolAs(a.asAdmin, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1 })).isError).toBeFalsy();
    const second = await callToolAs(a.asAdmin, "update_company_settings", { large_order_threshold: 250000 });
    expect(second.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, large_order_threshold: 250000, source: "saved" });
    const read = await callToolAs(a.asMember, "get_company_settings", {});
    expect(read.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, large_order_threshold: 250000 });
  });

  it("refuses an update with nothing to change", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asAdmin, "update_company_settings", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Nothing to change/);
  });

  it("caches under org:<orgId>:settings and clears the cache on update", async () => {
    const a = await company("Alpha");
    const key = tenantKey(a.asAdmin, "settings");
    expect(key).toBe(`org:${a.orgId}:settings`);

    await callToolAs(a.asMember, "get_company_settings", {});
    expect(await env.SETTINGS_CACHE.get(key, "json")).toMatchObject({ org: a.orgId, settings: { source: "default" } });

    await callToolAs(a.asAdmin, "update_company_settings", { currency: "GBP" });
    expect(await env.SETTINGS_CACHE.get(key)).toBeNull();
    expect((await callToolAs(a.asMember, "get_company_settings", {})).structuredContent.currency).toBe("GBP");
  });

  it("two companies never share a cached copy", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    await callToolAs(a.asAdmin, "update_company_settings", { currency: "EUR" });
    await callToolAs(a.asMember, "get_company_settings", {});
    const read = await callToolAs(b.asMember, "get_company_settings", {});
    expect(read.structuredContent.currency).toBe("PKR");
  });

  it("ignores a cached entry that belongs to another company, even under its own key", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    const planted = { org: b.orgId, settings: { currency: "SAR", fiscal_year_start_month: 3, large_order_threshold: 1, source: "saved", updated_at: null } };
    await env.SETTINGS_CACHE.put(tenantKey(a.asAdmin, "settings"), JSON.stringify(planted));
    const read = await callToolAs(a.asMember, "get_company_settings", {});
    expect(read.structuredContent.currency).toBe("PKR");
  });

  it("row-level security keeps one company's settings row from another", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    await callToolAs(a.asAdmin, "update_company_settings", { currency: "AED" });
    const seenByB = await forTenant({ databaseUrl: env.HYPERDRIVE.connectionString, orgId: b.orgId }, async (db) =>
      (await db.query("SELECT org_id FROM company_settings")).rows,
    );
    expect(seenByB).toEqual([]);
  });

  it("an enterprise company's settings live in its own database", async () => {
    const r = await company("Retail");
    await sharedOwner.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [r.orgId]);
    const admin = await contextOf(r.admin.userId, r.orgId);
    expect(admin.tier).toBe("enterprise");
    expect((await callToolAs(admin, "update_company_settings", { currency: "USD" })).isError).toBeFalsy();
    expect(await settingsRows(retailerOwner, r.orgId)).toBe(1);
    expect(await settingsRows(sharedOwner, r.orgId)).toBe(0);
  });
});

/** The accept page's calls, as the invitee's browser makes them. */
let signIns = 0;
async function signIn(email: string): Promise<string> {
  // A different test IP per sign-in, so these don't trip the sign-in rate limit.
  const ip = `192.0.2.${(++signIns % 200) + 20}`;
  const response = await authFetch("/api/auth/sign-in/email", { email, password: "correct-horse-battery-staple" }, undefined, ip);
  expect(response.status).toBe(200);
  return cookiesFrom(response);
}
const verify = (email: string) => env.DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?`).bind(email).run();
const accept = (invitationId: string, cookie: string) => authFetch("/api/auth/organization/accept-invitation", { invitationId }, cookie);
const idFrom = (link: string) => new URL(link).searchParams.get("id")!;
const roleIn = async (orgId: string, userId: string) =>
  (await env.DB.prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).first<{ role: string }>())?.role ?? null;

describe("invite_member", () => {
  it("refuses a member with a 403 and creates nothing", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asMember, "invite_member", { email: "new@example.test" });
    expect(text(result)).toMatch(/^403 Forbidden/);
    const n = await env.DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?`).bind(a.orgId).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("an admin gets an accept link; asking again returns the same open invitation", async () => {
    const a = await company("Alpha");
    const first = await callToolAs(a.asAdmin, "invite_member", { email: "New.Person@Example.test", role: "admin" });
    expect(first.isError, text(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email: "new.person@example.test", role: "admin", status: "created" });
    expect(first.structuredContent.accept_link).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
    const again = await callToolAs(a.asAdmin, "invite_member", { email: "new.person@example.test" });
    expect(again.structuredContent).toMatchObject({ status: "already_pending", accept_link: first.structuredContent.accept_link });
  });

  it("refuses to invite someone who is already a member", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asAdmin, "invite_member", { email: a.member.email });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/already a member/);
  });

  it("only the invited, verified, signed-in email can accept, and joins with the invited role", async () => {
    const a = await company("Alpha");
    const invitee = await signUp("Invitee");
    const stranger = await signUp("Stranger");
    const link = (await callToolAs(a.asAdmin, "invite_member", { email: invitee.email })).structuredContent.accept_link;
    const id = idFrom(link);

    // Not verified yet: Better Auth refuses (this server sends no email to verify it).
    expect((await accept(id, await signIn(invitee.email))).status).toBe(403);
    expect(await roleIn(a.orgId, invitee.userId)).toBeNull();

    // A different person, even with a verified email, can't use the link.
    await verify(stranger.email);
    expect((await accept(id, await signIn(stranger.email))).status).toBe(403);
    expect(await roleIn(a.orgId, stranger.userId)).toBeNull();

    // The invited email, verified: joins as a member.
    await verify(invitee.email);
    expect((await accept(id, await signIn(invitee.email))).status).toBe(200);
    expect(await roleIn(a.orgId, invitee.userId)).toBe("member");
    expect(await resolveTenant(env.DB, { sub: invitee.userId, org_id: a.orgId })).toMatchObject({ ok: true, tenant: { role: "member" } });

    // The link works once.
    expect((await accept(id, await signIn(invitee.email))).status).toBeGreaterThanOrEqual(400);
  });

  // Also a regression check: with Better Auth built on every route in index.ts,
  // this page request left its set-up half-started and every remove_member
  // test below timed out. Keep it before them.
  it("serves the accept page", async () => {
    const response = await authFetch("/accept-invitation?id=abc");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Join a company");
  });
});

describe("remove_member", () => {
  it("refuses a member with a 403 and removes nobody", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asMember, "remove_member", { email: a.admin.email });
    expect(text(result)).toMatch(/^403 Forbidden/);
    expect(await roleIn(a.orgId, a.admin.userId)).toBe("admin");
  });

  it("an admin removes a member, who loses access on their next call", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asAdmin, "remove_member", { email: a.member.email });
    expect(result.isError, text(result)).toBeFalsy();
    expect(await roleIn(a.orgId, a.member.userId)).toBeNull();
    expect(await resolveTenant(env.DB, { sub: a.member.userId, org_id: a.orgId })).toMatchObject({ ok: false });
    // Their own personal company is untouched.
    expect(await roleIn(a.member.personalOrgId, a.member.userId)).toBe("admin");
  });

  it("an admin can't remove themselves", async () => {
    const a = await company("Alpha");
    const result = await callToolAs(a.asAdmin, "remove_member", { email: a.admin.email });
    expect(text(result)).toMatch(/can't remove yourself/);
    expect(await roleIn(a.orgId, a.admin.userId)).toBe("admin");
  });

  it("can't reach another company's members, and answers the same as for an unknown email", async () => {
    const a = await company("Alpha");
    const b = await company("Beta");
    const other = await callToolAs(a.asAdmin, "remove_member", { email: b.member.email });
    const nobody = await callToolAs(a.asAdmin, "remove_member", { email: "nobody@example.test" });
    expect(other.isError).toBe(true);
    expect(text(other).replace(b.member.email, "X")).toBe(text(nobody).replace("nobody@example.test", "X"));
    expect(await roleIn(b.orgId, b.member.userId)).toBe("member");
  });
});
