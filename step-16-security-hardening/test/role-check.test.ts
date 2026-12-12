import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { copyDemoData, DEMO_ORG_ID } from "../src/demo-seed";

/**
 * The role check (book lessons 19.8 and 19.10): reads the catalog and fails if
 * anything lets a role get around row-level security. It complements the data
 * matrix (test/data-matrix.test.ts), which tries the rows themselves.
 */
const CONNECTOR = "stockroom_app";
const BUSINESS_TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "staging.flat_sales", "staging.order_lines_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf",
  // The tenants catalog (0008) carries org_id too, so it gets the same guard.
  "public.tenants",
  // Per-company settings (0009).
  "public.company_settings",
  // Policy documents and their passages, with the embeddings (0011).
  "public.policy_documents", "public.policy_passages",
  // Per-company sales playbooks (0014).
  "public.company_playbooks",
  // Bulk order imports and their progress (0017).
  "public.imports", "public.import_batches", "public.import_rows",
  // Year-end sales reports (0018), and the events outbox (0020).
  "public.reports", "public.event_outbox",
  // Step 16: the audit log, append-only for the connector.
  "public.audit_log",
];
const POLICY = "(org_id = current_setting('app.tenant_id'::text, true))";

let owner: Client;
beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
});
afterAll(() => owner.end());

describe("every business table", () => {
  it("is exactly the set of tables with an org_id column, so a new one can't be missed", async () => {
    const { rows } = await owner.query<{ t: string }>(
      `SELECT table_schema || '.' || table_name AS t FROM information_schema.columns
        WHERE column_name = 'org_id' AND table_schema IN ('public', 'staging') ORDER BY 1`,
    );
    expect(rows.map((r) => r.t).sort()).toEqual([...BUSINESS_TABLES].sort());
  });

  it("has row-level security enabled AND forced", async () => {
    const { rows } = await owner.query<{ t: string; enabled: boolean; forced: boolean }>(
      `SELECT n.nspname || '.' || c.relname AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname || '.' || c.relname = ANY($1)`,
      [BUSINESS_TABLES],
    );
    expect(rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of rows) expect(row, row.t).toMatchObject({ enabled: true, forced: true });
  });

  it("has one policy, for every role and every command, with the company check on reads AND writes", async () => {
    const { rows } = await owner.query<{ t: string; roles: string[]; cmd: string; qual: string; with_check: string; permissive: string }>(
      `SELECT schemaname || '.' || tablename AS t, roles::text[] AS roles, cmd, qual, with_check, permissive
         FROM pg_policies WHERE schemaname IN ('public', 'staging')`,
    );
    expect(rows.map((r) => r.t).sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const row of rows) {
      expect(row, row.t).toMatchObject({ roles: ["public"], cmd: "ALL", permissive: "PERMISSIVE", qual: POLICY, with_check: POLICY });
    }
  });
});

describe("nothing gets around the policies", () => {
  it("the connector can't bypass them: no BYPASSRLS, not a superuser", async () => {
    const { rows } = await owner.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1", [CONNECTOR]);
    expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  it("no role may TRUNCATE a business table (TRUNCATE ignores row-level security)", async () => {
    // Read the tables' grants directly: a local superuser passes every privilege
    // check, so has_table_privilege can't show what the owner gave up.
    const { rows } = await owner.query<{ t: string; grantee: string }>(
      `SELECT n.nspname || '.' || c.relname AS t, a.grantee::regrole::text AS grantee
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
              aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
        WHERE n.nspname || '.' || c.relname = ANY($1) AND a.privilege_type = 'TRUNCATE'`,
      [BUSINESS_TABLES],
    );
    expect(rows).toEqual([]);
  });

  it("the connector can execute no SECURITY DEFINER function outside the system catalog", async () => {
    const { rows } = await owner.query(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("the connector can read no view unless it is security_invoker, and no materialized view", async () => {
    const { rows } = await owner.query(
      `SELECT n.nspname || '.' || c.relname AS v, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_table_privilege($1, c.oid, 'SELECT')
          AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("functions the owner creates later aren't executable by everyone by default", async () => {
    const { rows } = await owner.query<{ public_execute: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
         FROM pg_default_acl d
        WHERE d.defaclobjtype = 'f' AND d.defaclnamespace = 0 AND d.defaclrole = (SELECT relowner FROM pg_class WHERE oid = 'public.orders'::regclass)`,
    );
    expect(rows).toEqual([{ public_execute: false }]);
  });
});

describe("the seed script works under the policies", () => {
  it("copies the demo company as a role that row-level security binds, setting the company per half", async () => {
    // The local owner is a superuser, which skips policies. To prove the seed
    // script doesn't rely on that, run it as a role the policies DO bind, with
    // the owner's table rights and no BYPASSRLS, exactly what FORCE means for an
    // owner without BYPASSRLS.
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'test_bound_owner') THEN
        CREATE ROLE test_bound_owner NOLOGIN NOBYPASSRLS;
      END IF; END $$`);
    await owner.query("GRANT USAGE ON SCHEMA public, staging TO test_bound_owner");
    await owner.query("GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public, staging TO test_bound_owner");
    await owner.query("GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO test_bound_owner");
    // pgvector's functions (casting text to vector), which the real owner can run as their owner.
    await owner.query("GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO test_bound_owner");
    const org = `org_bound_${crypto.randomUUID().slice(0, 8)}`;
    await owner.query("SET ROLE test_bound_owner");
    try {
      const copied = await copyDemoData(owner, org);
      expect(copied.orders).toBe(304);
      expect(copied.orderItems).toBe(608);
      expect(copied.flatSheetRows).toBeGreaterThan(0);
      // And without a company set, this role sees none of it.
      expect((await owner.query("SELECT count(*)::int AS n FROM orders")).rows[0]).toEqual({ n: 0 });
    } finally {
      await owner.query("RESET ROLE");
    }
    const n = await owner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org]);
    expect(n.rows[0]).toEqual({ n: 304 });
    expect(DEMO_ORG_ID).not.toBe(org);
  });
});
