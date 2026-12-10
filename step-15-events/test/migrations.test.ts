import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { applyMigrations, type Migration } from "../src/migrations";

/**
 * The migration runner, on a real Postgres. Each test works in its own empty
 * schema (via search_path), so it starts with no schema_migrations table and
 * never sees the real migrations that global-setup applied.
 */
let client: Client;
let schema: string;

beforeEach(async () => {
  schema = `mt_${crypto.randomUUID().replaceAll("-", "")}`;
  client = createClient(env.TEST_OWNER_DATABASE_URL);
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
});

afterEach(async () => {
  await client.query(`DROP SCHEMA ${schema} CASCADE`);
  await client.end();
});

const tables = async () =>
  (
    await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
      [schema],
    )
  ).rows.map((r) => r.table_name);

const first: Migration = { name: "0001_create_regions.sql", sql: "CREATE TABLE regions (id int PRIMARY KEY, name text NOT NULL);" };
const second: Migration = { name: "0002_add_region.sql", sql: "INSERT INTO regions VALUES (1, 'Punjab');" };

describe("applyMigrations", () => {
  it("applies files in number order, whatever order they are given in, and records each one", async () => {
    const result = await applyMigrations(client, [second, first]);
    expect(result.applied).toEqual(["0001_create_regions.sql", "0002_add_region.sql"]);
    const recorded = await client.query("SELECT name FROM schema_migrations ORDER BY name");
    expect(recorded.rows.map((r) => r.name)).toEqual(result.applied);
    expect((await client.query("SELECT name FROM regions")).rows).toEqual([{ name: "Punjab" }]);
  });

  it("runs each file only once", async () => {
    await applyMigrations(client, [first, second]);
    const again = await applyMigrations(client, [first, second]);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(["0001_create_regions.sql", "0002_add_region.sql"]);
    expect((await client.query("SELECT count(*)::int AS n FROM regions")).rows[0].n).toBe(1);
  });

  it("refuses a migration that was edited after it ran", async () => {
    await applyMigrations(client, [first]);
    const edited = { ...first, sql: first.sql.replace("name text", "title text") };
    await expect(applyMigrations(client, [edited])).rejects.toThrow(/was edited after it ran/);
  });

  it("refuses when a migration that ran is missing from the folder", async () => {
    await applyMigrations(client, [first, second]);
    await expect(applyMigrations(client, [second])).rejects.toThrow(/missing from db\/migrations/);
  });

  it("refuses a new migration numbered before one that already ran", async () => {
    const later: Migration = { name: "0002_later.sql", sql: "SELECT 1;" };
    await applyMigrations(client, [later]);
    await expect(applyMigrations(client, [first, later])).rejects.toThrow(/numbered before/);
  });

  it("rolls back a failing migration completely and does not record it", async () => {
    const broken: Migration = {
      name: "0002_broken.sql",
      sql: "CREATE TABLE half_done (id int); INSERT INTO no_such_table VALUES (1);",
    };
    await applyMigrations(client, [first]);
    await expect(applyMigrations(client, [first, broken])).rejects.toThrow(/0002_broken.sql failed and was rolled back/);
    expect(await tables()).toEqual(["regions", "schema_migrations"]); // no half_done
    const recorded = await client.query("SELECT name FROM schema_migrations");
    expect(recorded.rows.map((r) => r.name)).toEqual(["0001_create_regions.sql"]);
  });

  it("rejects badly named files and duplicate numbers before touching the database", async () => {
    await expect(applyMigrations(client, [{ name: "create.sql", sql: "" }])).rejects.toThrow(/Bad migration file name/);
    await expect(
      applyMigrations(client, [first, { name: "0001_again.sql", sql: "SELECT 1;" }]),
    ).rejects.toThrow(/share the number 0001/);
    expect(await tables()).toEqual([]);
  });
});
