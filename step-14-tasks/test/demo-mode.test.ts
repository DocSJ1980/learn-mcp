import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, withDb } from "../src/db";
import { companyNameFromEmail } from "../src/provision";
import { resolveTenant } from "../src/tenant";
import { authFetch, callToolAs, cookiesFrom, signUp, text } from "./helpers";

/**
 * Demo mode (DEMO_MODE = "true"), as on the deployed demo server: a judge
 * signs up and finds a company named after their email, on the plan they
 * picked, already holding the demo sales data, with no operator script run.
 * The other test files run with demo mode off (vitest.config.ts).
 */

const mutableEnv = env as unknown as { DEMO_MODE: string };
let sharedOwner: Client;
let retailerOwner: Client;
beforeAll(async () => {
  mutableEnv.DEMO_MODE = "true";
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
});
afterAll(async () => {
  mutableEnv.DEMO_MODE = "false";
  await Promise.all([sharedOwner.end(), retailerOwner.end()]);
});

let n = 0;
const PASSWORD = "correct-horse-battery-staple";

/** Signs up through the real endpoint, as the sign-up page does, optionally choosing a plan. */
async function demoSignUp(email: string, plan?: string) {
  const ip = `198.19.0.${(++n % 200) + 10}`;
  const response = await authFetch("/api/auth/sign-up/email", { email, password: PASSWORD, name: "Judge", ...(plan ? { demoPlan: plan } : {}) }, undefined, ip);
  expect(response.status, await response.clone().text()).toBe(200);
  const userId = ((await response.json()) as { user: { id: string } }).user.id;
  const org = await env.DB.prepare(`SELECT o."id", o."name" FROM "organization" o JOIN "member" m ON m."organizationId" = o."id" WHERE m."userId" = ?`)
    .bind(userId)
    .first<{ id: string; name: string }>();
  return { userId, orgId: org!.id, companyName: org!.name, cookie: cookiesFrom(response) };
}

const orders = (client: Client, orgId: string) =>
  client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]).then((r) => r.rows[0]!.n);
const catalog = (orgId: string) =>
  sharedOwner.query("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]).then((r) => r.rows);
const unique = () => crypto.randomUUID().slice(0, 8);
/** The company's first discount rule, and how many of its passages and product descriptions have embeddings. */
const policies = (client: Client, orgId: string) =>
  client
    .query<{ rule: string | null; passages: number; products: number }>(
      `SELECT (SELECT content FROM policy_passages WHERE org_id = $1 AND document_id = 'discounts' AND line = 1) AS rule,
              (SELECT count(*)::int FROM policy_passages WHERE org_id = $1) AS passages,
              (SELECT count(description_embedding)::int FROM products WHERE org_id = $1) AS products`,
      [orgId],
    )
    .then((r) => r.rows[0]!);

/** The company's tenant context, as /mcp would build it. */
async function tenantOf(judge: { userId: string; orgId: string }) {
  const ctx = await resolveTenant(env.DB, { sub: judge.userId, org_id: judge.orgId });
  if (!ctx.ok) throw new Error(ctx.reason);
  return ctx.tenant;
}

describe("company names from the email", () => {
  it("uses the company domain, or the person's name for a personal mailbox", () => {
    expect(companyNameFromEmail("sana@acme-foods.com")).toBe("Acme Foods");
    expect(companyNameFromEmail("ops@bigretail.com.pk")).toBe("Bigretail");
    expect(companyNameFromEmail("ali@mail.stockroom.co.uk")).toBe("Stockroom");
    expect(companyNameFromEmail("sana.khan@gmail.com")).toBe("Sana Khan's company");
    expect(companyNameFromEmail("x@outlook.com")).toBe("X's company");
    expect(companyNameFromEmail("<script>@evil.com")).toBe("Evil");
  });
});

describe("a judge signs up on the demo server", () => {
  it("shared plan (the default): company named after the email, demo data in the shared database, tools answer at once", async () => {
    const domain = `shop${unique()}.test`;
    const judge = await demoSignUp(`judge@${domain}`);
    expect(judge.companyName).toBe(companyNameFromEmail(`judge@${domain}`));
    expect(await orders(sharedOwner, judge.orgId)).toBe(0); // nothing is written until the user agrees
    const tenant = await tenantOf(judge);
    const offered = await callToolAs(tenant, "list_orders", { limit: 1 });
    expect(offered.isError).toBe(true);
    expect(text(offered)).toMatch(/NO_DATA.*load_sample_data/s);
    expect(await orders(sharedOwner, judge.orgId)).toBe(0);
    const loaded = await callToolAs(tenant, "load_sample_data", {});
    expect(loaded.isError, text(loaded)).toBeFalsy();
    expect(text(await callToolAs(tenant, "load_sample_data", {}))).toMatch(/already has data/);
    expect(await orders(sharedOwner, judge.orgId)).toBe(304);
    expect(await orders(retailerOwner, judge.orgId)).toBe(0);
    expect(await catalog(judge.orgId)).toEqual([]);
    // Step 8: the shared plan's sample policies, already embedded, and the products' embeddings.
    expect(await policies(sharedOwner, judge.orgId)).toMatchObject({ rule: expect.stringMatching(/up to 15%/), passages: 19, products: 13 });

    const ctx = await resolveTenant(env.DB, { sub: judge.userId, org_id: judge.orgId });
    if (!ctx.ok) throw new Error(ctx.reason);
    expect(ctx.tenant).toMatchObject({ tier: "shared", role: "admin" });
    const listed = await callToolAs(ctx.tenant, "list_orders", { limit: 1 });
    expect(listed.isError, text(listed)).toBeFalsy();
    expect(listed.structuredContent.total_matching).toBe(304);
  });

  it("enterprise plan: placed on its own database, demo data only there", async () => {
    const judge = await demoSignUp(`judge@ent${unique()}.test`, "enterprise");
    expect(await catalog(judge.orgId)).toEqual([{ tier: "enterprise", database_binding: "HYPERDRIVE_RETAILER" }]);
    expect((await callToolAs(await tenantOf(judge), "load_sample_data", {})).isError).toBeFalsy();
    expect(await orders(retailerOwner, judge.orgId)).toBe(304);
    expect(await orders(sharedOwner, judge.orgId)).toBe(0);
    // Step 8: the enterprise plan's own policies (a lower discount limit), only in its own database.
    expect(await policies(retailerOwner, judge.orgId)).toMatchObject({ rule: expect.stringMatching(/up to 10%/), passages: 18, products: 13 });
    expect((await policies(sharedOwner, judge.orgId)).passages).toBe(0);

    const ctx = await resolveTenant(env.DB, { sub: judge.userId, org_id: judge.orgId });
    if (!ctx.ok) throw new Error(ctx.reason);
    expect(ctx.tenant.tier).toBe("enterprise");
    expect((await callToolAs(ctx.tenant, "get_sales_summary", { group_by: "month" })).structuredContent.total.orders).toBe(304);
  });

  it("an unknown plan value falls back to shared", async () => {
    const judge = await demoSignUp(`judge@odd${unique()}.test`, "platinum");
    expect(await catalog(judge.orgId)).toEqual([]);
  });

  it("refuses a member, so only the company's admin fills it", async () => {
    const judge = await demoSignUp(`judge@mem${unique()}.test`);
    const member = { ...(await tenantOf(judge)), role: "member" as const };
    expect(text(await callToolAs(member, "load_sample_data", {}))).toMatch(/403 Forbidden/);
    expect(await orders(sharedOwner, judge.orgId)).toBe(0);
  });

  it("the sign-up and consent pages show the demo choices", async () => {
    const page = await (await authFetch("/sign-in", undefined, undefined, "198.19.1.1")).text();
    expect(page).toContain('data-demo="true"');
    expect(page).toContain('value="enterprise"');
  });
});

describe("invitations on the demo server", () => {
  it("are accepted without the verify-email step, but still only by the invited email", async () => {
    const admin = await demoSignUp(`boss@inv${unique()}.test`);
    const adminCtx = await resolveTenant(env.DB, { sub: admin.userId, org_id: admin.orgId });
    if (!adminCtx.ok) throw new Error(adminCtx.reason);
    const inviteeEmail = `guest-${unique()}@gmail.com`;
    const invitee = await demoSignUp(inviteeEmail);
    const stranger = await demoSignUp(`stranger-${unique()}@gmail.com`);
    const link = (await callToolAs(adminCtx.tenant, "invite_member", { email: inviteeEmail })).structuredContent.accept_link;
    const invitationId = new URL(link).searchParams.get("id");

    const byStranger = await authFetch("/api/auth/organization/accept-invitation", { invitationId }, stranger.cookie, "198.19.2.1");
    expect(byStranger.status).toBe(403);
    const accepted = await authFetch("/api/auth/organization/accept-invitation", { invitationId }, invitee.cookie, "198.19.2.2");
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await resolveTenant(env.DB, { sub: invitee.userId, org_id: admin.orgId })).toMatchObject({ ok: true, tenant: { role: "member" } });
  });
});

describe("what the connector may do for sample data (migration 0016)", () => {
  const asConnector = (orgId: string, sql: string, params: unknown[] = []) =>
    withDb(env.HYPERDRIVE.connectionString, async (db) => {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return (await db.query(sql, params)).rows;
    }, { readOnly: false });
  const place = "INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')";

  it("can't change or remove a company's tier, or add a second row for it", async () => {
    const judge = await demoSignUp(`judge@lock${unique()}.test`, "enterprise");
    await expect(asConnector(judge.orgId, "UPDATE tenants SET tier = 'shared', database_binding = NULL WHERE org_id = $1", [judge.orgId])).rejects.toMatchObject({ code: "42501" });
    await expect(asConnector(judge.orgId, "DELETE FROM tenants WHERE org_id = $1", [judge.orgId])).rejects.toMatchObject({ code: "42501" });
    await expect(asConnector(judge.orgId, place, [judge.orgId])).rejects.toMatchObject({ code: "23505" });
  });

  it("can't place, or write rows for, a company other than the one set for its transaction", async () => {
    const victim = `org_victim_${unique()}`;
    await expect(asConnector(`org_attacker_${unique()}`, place, [victim])).rejects.toMatchObject({ code: "42501" });
    await expect(asConnector(`org_attacker_${unique()}`, "INSERT INTO categories (org_id, name) VALUES ($1, 'x')", [victim])).rejects.toMatchObject({ code: "42501" });
    expect(await catalog(victim)).toEqual([]);
  });
});

describe("with demo mode off", () => {
  it("a new company starts empty and named after the person, as in steps 4 to 6", async () => {
    mutableEnv.DEMO_MODE = "false";
    try {
      const person = await signUp("Plain");
      const name = await env.DB.prepare(`SELECT "name" FROM "organization" WHERE "id" = ?`).bind(person.personalOrgId).first<{ name: string }>();
      expect(name?.name).toBe("Plain's company");
      expect(await orders(sharedOwner, person.personalOrgId)).toBe(0);
    } finally {
      mutableEnv.DEMO_MODE = "true";
    }
  });
});
