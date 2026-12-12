import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/db";
import { CALL_LIMIT_PER_MINUTE } from "../src/server";
import { createTenantRouter } from "../src/tenant-router";
import { callToolAs, callToolOnceAs, text } from "./helpers";
import { makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 16, SECURITY.md R8 (abuse and cost), R9 (secrets) and R11 (audit).
 */

let sharedOwner: Client;
let retailerOwner: Client;
let t: TwoTenants;

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);
  t = await makeTwoTenants(sharedOwner, retailerOwner);
});
afterAll(() => Promise.all([sharedOwner.end(), retailerOwner.end()]));
afterEach(() => vi.restoreAllMocks());

const auditRows = async (orgId: string, requestId: string, owner = sharedOwner) =>
  (
    await owner.query<{ user_id: string; tool: string; outcome: string; detail: string | null; duration_ms: number }>(
      "SELECT user_id, tool, outcome, detail, duration_ms FROM audit_log WHERE org_id = $1 AND request_id = $2 ORDER BY seq",
      [orgId, requestId],
    )
  ).rows;

describe("the audit log (R11)", () => {
  it("records user, tool, outcome and duration for every call, and nothing the user typed", async () => {
    const requestId = `req_audit_${crypto.randomUUID().slice(0, 8)}`;
    const admin = { ...t.a.asAdmin, requestId };
    const member = { ...t.a.asMember, requestId };
    await callToolOnceAs(admin, "list_orders", { limit: 2 });
    await callToolOnceAs(admin, "remove_member", { email: t.a.member.email });
    await callToolOnceAs(admin, "remove_member", { email: t.a.member.email, confirmation_token: "v1.forged.forged", confirm: "REMOVE" });
    await callToolOnceAs(member, "list_company_members", {});

    const rows = await auditRows(t.a.orgId, requestId);
    expect(rows.map((r) => [r.user_id, r.tool, r.outcome, r.detail])).toEqual([
      [t.a.asAdmin.userId, "list_orders", "ok", null],
      [t.a.asAdmin.userId, "remove_member", "confirm_asked", null],
      [t.a.asAdmin.userId, "remove_member", "refused", "changed"],
      [t.a.asMember.userId, "list_company_members", "forbidden", null],
    ]);
    for (const r of rows) expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    // Every column, whole table, for this request: no email, no token, no argument.
    const all = await sharedOwner.query("SELECT * FROM audit_log WHERE request_id = $1", [requestId]);
    const dump = JSON.stringify(all.rows);
    expect(dump).not.toContain(t.a.member.email);
    expect(dump).not.toContain("forged");
    expect(dump).not.toContain("REMOVE");
  });

  it("lands in the enterprise company's own database, and no company can read another's rows", async () => {
    const requestId = `req_audit_${crypto.randomUUID().slice(0, 8)}`;
    await callToolOnceAs({ ...t.b.asAdmin, requestId }, "list_orders", { limit: 1 });
    expect(await auditRows(t.b.orgId, requestId, retailerOwner)).toHaveLength(1);
    expect(await auditRows(t.b.orgId, requestId, sharedOwner)).toHaveLength(0);

    await callToolOnceAs({ ...t.a.asAdmin, requestId }, "list_orders", { limit: 1 });
    // As the connector role (what the Worker uses) on the shared database, with
    // company B set: row-level security hides A's row; with A set, it shows.
    const connector = createClient(env.HYPERDRIVE.connectionString);
    await connector.connect();
    try {
      const countAs = async (orgId: string) => {
        await connector.query("BEGIN");
        await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const { rows } = await connector.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE request_id = $1", [requestId]);
        await connector.query("COMMIT");
        return rows[0]!.n;
      };
      expect(await countAs(t.b.orgId)).toBe(0);
      expect(await countAs(t.a.orgId)).toBe(1);
    } finally {
      await connector.end();
    }
  });

  it("is append-only for the app: the connector role can't change or delete a row", async () => {
    const router = createTenantRouter(env);
    for (const statement of ["UPDATE audit_log SET outcome = 'ok'", "DELETE FROM audit_log"]) {
      await expect(router.forTenant(t.a.asAdmin, (sql) => sql.query(statement), { readOnly: false }), statement).rejects.toThrow(/permission denied/);
    }
  });
});

describe("per-user call limit (R8)", () => {
  it("answers RATE_LIMITED, runs nothing and audits it when Cloudflare's limiter says no", async () => {
    const keys: string[] = [];
    vi.spyOn(env.CALL_LIMIT, "limit").mockImplementation(async ({ key }) => {
      keys.push(key);
      return { success: false };
    });
    const requestId = `req_limit_${crypto.randomUUID().slice(0, 8)}`;
    const result = await callToolOnceAs({ ...t.a.asAdmin, requestId }, "list_orders", { limit: 1 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^RATE_LIMITED/);
    // Counted per user, inside their company.
    expect(keys).toEqual([`org:${t.a.orgId}:user:${t.a.asAdmin.userId}:calls`]);
    expect((await auditRows(t.a.orgId, requestId)).map((r) => r.outcome)).toEqual(["rate_limited"]);
  });

  it("keeps working if the limiter itself fails (the exact write limit still holds)", async () => {
    vi.spyOn(env.CALL_LIMIT, "limit").mockRejectedValue(new Error("limiter down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await callToolAs(t.a.asAdmin, "list_orders", { limit: 1 })).isError).toBeFalsy();
  });

  it("is configured at the limit the code reports", () => {
    const config = (import.meta.glob("../cloudflare.config.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)["../cloudflare.config.ts"]!;
    expect(config).toMatch(new RegExp(`CALL_LIMIT: bindings\\.rateLimit\\(\\{[\\s\\S]*?limit: ${CALL_LIMIT_PER_MINUTE}, period: 60`));
  });
});

describe("secrets stay out of code, logs, errors and results (R9)", () => {
  // Things that look like real credentials. Placeholders (PASSWORD, replace-with-…) don't match.
  const SECRET_PATTERNS: [string, RegExp][] = [
    ["Cloudflare API token", /\bcfat_[A-Za-z0-9]{20,}/],
    ["Postgres URL with a password", /postgres(?:ql)?:\/\/[^:\s/]+:(?!PASSWORD@)[^@\s]{8,}@/],
    ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["Stripe live key", /\bsk_live_[A-Za-z0-9]{10,}/],
    ["webhook secret value", /\bwhsec_[A-Za-z0-9+/]{30,}/],
    ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ];

  it("appear in no committed source, config, script, migration or doc of this step", () => {
    const files = import.meta.glob(
      ["../{src,scripts,widgets,db,migrations,policies,samples,evals}/**/*.{ts,tsx,mjs,sql,md,json,csv}", "../*.{ts,json,md,example}", "../.dev.vars.example", "../.env.example"],
      { query: "?raw", import: "default", eager: true },
    ) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(50);
    const found = Object.entries(files).flatMap(([file, body]) => SECRET_PATTERNS.filter(([, re]) => re.test(body)).map(([kind]) => `${file}: ${kind}`));
    expect(found).toEqual([]);
  });

  it("never reach a log line or a tool result, even when calls fail", async () => {
    const lines: string[] = [];
    for (const level of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    const results = [
      await callToolOnceAs(t.a.asAdmin, "list_orders", { limit: 1 }),
      await callToolOnceAs(t.a.asAdmin, "remove_member", { email: t.a.member.email, confirmation_token: "v1.bad.bad", confirm: "REMOVE" }),
      await callToolOnceAs(t.a.asAdmin, "get_import_status", { import_id: crypto.randomUUID() }),
      await callToolOnceAs(t.a.asMember, "update_company_settings", { currency: "USD" }),
    ];
    const haystack = JSON.stringify(results) + lines.join("\n");
    for (const secret of [env.CONFIRM_SECRET, env.BETTER_AUTH_SECRET]) expect(haystack).not.toContain(secret);
    for (const [kind, re] of [["Postgres URL", /postgres(?:ql)?:\/\/\S+@/], ["Bearer", /Bearer\s+\S{20,}/]] as const) expect(haystack, kind).not.toMatch(re);
  });
});

describe("secret rotation (R9)", () => {
  it("reads BETTER_AUTH_SECRETS newest first, and refuses a malformed list without echoing it", async () => {
    const { parseVersionedSecrets } = await import("../src/auth");
    const a = "a".repeat(32);
    const b = "b".repeat(40);
    expect(parseVersionedSecrets(`2:${b},1:${a}`)).toEqual([{ version: 2, value: b }, { version: 1, value: a }]);
    for (const bad of [`x:${a}`, "2:short", `2:${a},2:${b}`, a]) {
      let message = "";
      try {
        parseVersionedSecrets(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, bad).toMatch(/^BETTER_AUTH_SECRETS/);
      expect(message).not.toContain(a);
    }
  });
});
