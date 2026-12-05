// Runs once per test run, in Node (not in the Workers runtime).
//
// Creates a fresh, empty Postgres database that this run owns, applies the real
// db/migrations/ to it with the real runner, and drops it when the run ends.
// The tests never touch Neon and never share data with another run.
//
// The server is the local Postgres 18 container (pnpm db:test:up). Point
// TEST_DATABASE_URL at another server's maintenance database to use it instead.
import { Client } from "pg";
import { applyMigrations } from "../src/migrations.ts";
import { readMigrations } from "../scripts/migrate.ts";
import { TEST_DATABASE_NAME, TEST_SERVER_URL, testDatabaseUrl } from "./test-database.ts";

async function withServer<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: TEST_SERVER_URL });
  client.on("error", () => {});
  try {
    await client.connect();
  } catch {
    throw new Error("Can't reach the test Postgres at 127.0.0.1:5433. Start it with: pnpm db:test:up");
  }
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export async function setup(): Promise<void> {
  // The name is made from letters, digits and _ only, so it is safe to quote here.
  await withServer((server) => server.query(`CREATE DATABASE "${TEST_DATABASE_NAME}"`));
  const client = new Client({ connectionString: testDatabaseUrl() });
  client.on("error", () => {});
  await client.connect();
  try {
    await applyMigrations(client, await readMigrations());
  } finally {
    await client.end();
  }
}

export async function teardown(): Promise<void> {
  await withServer((server) => server.query(`DROP DATABASE IF EXISTS "${TEST_DATABASE_NAME}" WITH (FORCE)`));
}
