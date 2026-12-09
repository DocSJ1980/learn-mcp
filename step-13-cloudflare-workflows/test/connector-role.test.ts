import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";

/**
 * The connector role (migration 0006), checked on this run's own database.
 *
 * The Worker connects through env.HYPERDRIVE, which in tests points at the run's
 * database as stockroom_app, exactly as the production Hyperdrive config points
 * at the step-13 branch as stockroom_app. So these tests check the rights the
 * deployed server really has.
 */
const ROLE = "stockroom_app";
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "policy_documents", "policy_passages"];
const STAGING_TABLES = ["flat_sales", "order_lines_1nf", "orders_2nf", "products_2nf", "order_lines_2nf"];

let owner: Client; // the owner, to read the catalog
let worker: Client; // the connector, as the Worker connects

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  worker = createClient(env.HYPERDRIVE.connectionString);
  await Promise.all([owner.connect(), worker.connect()]);
});
afterAll(() => Promise.all([owner.end(), worker.end()]));

/** Runs `sql` as the connector inside a rolled-back transaction and returns the SQLSTATE it failed with. */
async function refusalCode(sql: string): Promise<string | undefined> {
  await worker.query("BEGIN");
  try {
    await worker.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  } finally {
    await worker.query("ROLLBACK");
  }
}

describe("the connector role's attributes", () => {
  it("has no BYPASSRLS, so row-level security policies always apply to it", async () => {
    const { rows } = await owner.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
    expect(rows).toHaveLength(1); // the role exists, so the check below means something
    expect(rows[0]!.rolbypassrls).toBe(false);
  });

  it("is not a superuser and can't create roles or databases", async () => {
    const { rows } = await owner.query(
      "SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin FROM pg_roles WHERE rolname = $1",
      [ROLE],
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolcanlogin: true });
  });

  it("belongs to no other role, so it inherits nothing (not neon_superuser, not pg_read_all_data)", async () => {
    const { rows } = await owner.query(
      "SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1",
      [ROLE],
    );
    expect(rows).toEqual([]);
  });

  it("owns no table, so it can't ALTER or DROP any of them", async () => {
    const { rows } = await owner.query("SELECT tablename FROM pg_tables WHERE tableowner = $1", [ROLE]);
    expect(rows).toEqual([]);
  });

  it("is the role the Worker connects as, on this run's own database (never Neon)", async () => {
    const { rows } = await worker.query<{ who: string; db: string }>("SELECT current_user AS who, current_database() AS db");
    expect(rows[0]!.who).toBe(ROLE);
    expect(rows[0]!.db).toMatch(/^learn_mcp_test_/);
  });
});

describe("what the connector may do", () => {
  it("reads and writes rows in every business table", async () => {
    for (const table of BUSINESS_TABLES) {
      const { rows } = await owner.query<Record<string, boolean>>(
        `SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i,
                has_table_privilege($1, $2, 'UPDATE') AS u, has_table_privilege($1, $2, 'DELETE') AS d`,
        [ROLE, `public.${table}`],
      );
      expect(rows[0], table).toEqual({ s: true, i: true, u: true, d: true });
    }
  });

  it("really can insert a business row (rolled back), including one that takes an identity id", async () => {
    // Row-level security (0007) needs the company set first, as forTenant does.
    const code = await refusalCode(
      "SELECT set_config('app.tenant_id', 'org_role_test', true); INSERT INTO categories (org_id, name) VALUES ('org_role_test', 'Role test category')",
    );
    expect(code).toBeUndefined();
  });

  it("only reads the staging tables, plus adding to the flat sheet for sample data (0016)", async () => {
    for (const table of STAGING_TABLES) {
      const { rows } = await owner.query<Record<string, boolean>>(
        `SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i,
                has_table_privilege($1, $2, 'UPDATE') AS u, has_table_privilege($1, $2, 'DELETE') AS d`,
        [ROLE, `staging.${table}`],
      );
      expect(rows[0], table).toEqual({ s: true, i: table === "flat_sales", u: false, d: false });
    }
  });
});

describe("what the connector may not do", () => {
  it("may not TRUNCATE any table (row-level security doesn't apply to TRUNCATE)", async () => {
    const { rows } = await owner.query<{ table: string }>(
      `SELECT n.nspname || '.' || c.relname AS table
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
          AND has_table_privilege($1, c.oid, 'TRUNCATE')`,
      [ROLE],
    );
    expect(rows).toEqual([]);
    expect(await refusalCode("TRUNCATE orders CASCADE")).toBe("42501"); // insufficient_privilege
  });

  it("may not change the schema: create, alter or drop", async () => {
    expect(await refusalCode("CREATE TABLE public.sneaky (id int)")).toBe("42501");
    expect(await refusalCode("CREATE TABLE staging.sneaky (id int)")).toBe("42501");
    expect(await refusalCode("ALTER TABLE orders ADD COLUMN note text")).toBe("42501");
    expect(await refusalCode("DROP TABLE order_items")).toBe("42501");
    expect(await refusalCode("CREATE SCHEMA sneaky")).toBe("42501");
  });

  it("may not create functions in the schemas the tools read", async () => {
    expect(await refusalCode("CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT 1'")).toBe("42501");
  });

  it("may not read or edit the migration history", async () => {
    expect(await refusalCode("SELECT * FROM schema_migrations")).toBe("42501");
    expect(await refusalCode("DELETE FROM schema_migrations")).toBe("42501");
  });

  it("may not give itself more rights", async () => {
    expect(await refusalCode(`ALTER ROLE ${ROLE} BYPASSRLS`)).toBe("42501");
  });
});
