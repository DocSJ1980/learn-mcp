import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient, DatabaseUnavailableError, isUnavailable, withDb } from "../src/db";

/**
 * The Worker's connection to Postgres, against this run's own local database
 * (see test/global-setup.ts), never a mock: a mock can't catch wrong SQL.
 */
describe("withDb", () => {
  it("connects, runs a query and returns its result", async () => {
    const row = await withDb(env.HYPERDRIVE.connectionString, async (db) => (await db.query<{ one: number }>("SELECT 1 AS one")).rows[0]);
    expect(row).toEqual({ one: 1 });
  });

  it("runs in a read-only transaction, so a write is refused by Postgres", async () => {
    await expect(
      withDb(env.HYPERDRIVE.connectionString, (db) => db.query("CREATE TABLE should_not_exist (id int)")),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("can open a read-write transaction when asked", async () => {
    const value = await withDb(
      env.HYPERDRIVE.connectionString,
      async (db) => {
        await db.query("CREATE TEMP TABLE scratch (id int)");
        await db.query("INSERT INTO scratch VALUES (7)");
        return (await db.query<{ id: number }>("SELECT id FROM scratch")).rows[0]?.id;
      },
      { readOnly: false },
    );
    expect(value).toBe(7);
  });

  it("reports an unreachable database as DatabaseUnavailableError, not a crash", async () => {
    const nowhere = "postgres://postgres@127.0.0.1:1/postgres";
    await expect(withDb(nowhere, (db) => db.query("SELECT 1"))).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });

  it("treats Hyperdrive's 58000 and lost connections as unavailable, and a wrong query as not", async () => {
    expect([isUnavailable({ code: "58000" }), isUnavailable({ code: "08006" }), isUnavailable({ code: "42P01" }), isUnavailable(new Error("x"))]).toEqual([true, true, false, false]);
    await expect(withDb(env.TEST_OWNER_DATABASE_URL, (db) => db.query("SELECT * FROM no_such_table"))).rejects.not.toBeInstanceOf(DatabaseUnavailableError);
  });

  it("gives every client an error listener, so a dropped connection is only logged", () => {
    const client = createClient(env.HYPERDRIVE.connectionString);
    expect(client.listenerCount("error")).toBe(1);
  });
});
