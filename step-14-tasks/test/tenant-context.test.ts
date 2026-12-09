import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  resolveEnvelope,
  resolveTenant,
  tenantEnvelope,
  TenantEnvelopeSchema,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/tenant";
import { addMember, removeMember, signUp } from "./helpers";

/**
 * The tenant module on its own: the context it builds, and the helpers every
 * later step uses to name keys, Durable Objects and background messages.
 */

const ctxA: TenantContext = { orgId: "org_a", userId: "user_1", role: "admin", tier: "shared", requestId: "req_1" };
const ctxB: TenantContext = { orgId: "org_b", userId: "user_1", role: "admin", tier: "shared", requestId: "req_2" };

describe("resolveTenant builds one context per request", () => {
  it("returns company, user, current role, tier and the request id", async () => {
    const alice = await signUp("Alice");
    const result = await resolveTenant(env.DB, { sub: alice.userId, org_id: alice.personalOrgId }, "req_abc");
    expect(result).toEqual({
      ok: true,
      tenant: { orgId: alice.personalOrgId, userId: alice.userId, role: "admin", tier: "shared", requestId: "req_abc" },
    });
  });

  it("gives each request its own id when none is passed", async () => {
    const alice = await signUp("Alice");
    const claims = { sub: alice.userId, org_id: alice.personalOrgId };
    const [one, two] = await Promise.all([resolveTenant(env.DB, claims), resolveTenant(env.DB, claims)]);
    expect(one.ok && two.ok && one.tenant.requestId !== two.tenant.requestId).toBe(true);
  });

  it("refuses a token without a company or without a user", async () => {
    const alice = await signUp("Alice");
    expect(await resolveTenant(env.DB, { sub: alice.userId })).toMatchObject({ ok: false });
    expect(await resolveTenant(env.DB, { org_id: alice.personalOrgId })).toMatchObject({ ok: false });
    expect(await resolveTenant(env.DB, { sub: alice.userId, org_id: 42 })).toMatchObject({ ok: false });
  });

  it("ignores any role or tier written into the token, and reads the role from the membership table", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "member");
    const result = await resolveTenant(env.DB, {
      sub: member.userId,
      org_id: owner.personalOrgId,
      role: "admin",
      tier: "enterprise",
    });
    expect(result).toMatchObject({ ok: true, tenant: { role: "member", tier: "shared" } });
  });
});

describe("tenantKey", () => {
  it("puts the company first", () => {
    expect(tenantKey(ctxA, "settings")).toBe("org:org_a:settings");
    expect(tenantKey(ctxA, "cache", "sales-summary", "2025.v1")).toBe("org:org_a:cache:sales-summary:2025.v1");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(ctxB, "settings"));
  });

  it("refuses a part that could fake another segment or another company", () => {
    expect(() => tenantKey(ctxA, "settings:org:org_b")).toThrow();
    expect(() => tenantKey(ctxA, "a b")).toThrow();
    expect(() => tenantKey(ctxA, "")).toThrow();
    expect(() => tenantKey(ctxA)).toThrow();
  });

  it("refuses a company id with a separator in it", () => {
    expect(() => tenantKey({ orgId: "org_a:settings" }, "x")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-person objects by company and user", () => {
    expect(tenantObjectName(ctxA)).toBe("org:org_a:user:user_1");
  });

  it("names company-wide objects by company alone", () => {
    expect(tenantObjectName(ctxA, "company")).toBe("org:org_a");
  });

  it("keeps the same user in two companies apart", () => {
    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));
  });

  it("refuses ids with a separator in them", () => {
    expect(() => tenantObjectName({ orgId: "org_a", userId: "u:1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "org_a:user:x", userId: "u1" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries only company, user and request id: never the role or tier", () => {
    expect(tenantEnvelope(ctxA)).toEqual({ orgId: "org_a", userId: "user_1", requestId: "req_1" });
  });

  it("rejects an envelope that is missing a field or carries extra ones", () => {
    expect(TenantEnvelopeSchema.safeParse({ orgId: "org_a", userId: "user_1" }).success).toBe(false);
    expect(TenantEnvelopeSchema.safeParse({ ...tenantEnvelope(ctxA), role: "admin" }).success).toBe(false);
  });

  it("re-checks membership and the current role when the work runs", async () => {
    const owner = await signUp("Alice");
    const member = await signUp("Amir");
    await addMember(owner.personalOrgId, member.userId, "admin");
    const resolved = await resolveTenant(env.DB, { sub: member.userId, org_id: owner.personalOrgId }, "req_queued");
    if (!resolved.ok) throw new Error(resolved.reason);
    const envelope = tenantEnvelope(resolved.tenant);

    // Demoted after the work was queued: the handler sees the role as it is now.
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(member.userId, owner.personalOrgId)
      .run();
    expect(await resolveEnvelope(env.DB, envelope)).toMatchObject({ ok: true, tenant: { role: "member", requestId: "req_queued" } });

    // Removed: the work stops.
    await removeMember(owner.personalOrgId, member.userId);
    expect(await resolveEnvelope(env.DB, envelope)).toMatchObject({ ok: false });
  });

  it("refuses an envelope that names a company the user never belonged to", async () => {
    const alice = await signUp("Alice");
    const bilal = await signUp("Bilal");
    const forged = { orgId: bilal.personalOrgId, userId: alice.userId, requestId: "req_forged" };
    expect(await resolveEnvelope(env.DB, forged)).toMatchObject({ ok: false });
  });
});
