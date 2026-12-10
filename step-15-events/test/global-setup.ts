// Runs once per test run, in Node (not in the Workers runtime).
//
// Creates a fresh, empty Postgres database that this run owns, applies the real
// db/migrations/ to it with the real runner, and drops it when the run ends.
// The tests never touch Neon and never share data with another run.
//
// The server is the local Postgres 18 + pgvector 0.8.7 container (pnpm db:test:up, the same pgvector as Neon). Point
// TEST_DATABASE_URL at another server's maintenance database to use it instead.
import { Client } from "pg";
import { applyMigrations } from "../src/migrations.ts";
import { readMigrations } from "../scripts/migrate.ts";
import { embedProducts, loadPolicies, readSet } from "../scripts/embed.ts";
import { DEMO_ORG_ID } from "../src/demo-seed.ts";
import { testEmbedder } from "../src/embeddings.ts";
import { TEST_DATABASE_NAME, TEST_RETAILER_DATABASE_NAME, TEST_SERVER_URL, testDatabaseUrl } from "./test-database.ts";

async function withServer<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: TEST_SERVER_URL });
  client.on("error", () => {});
  try {
    await client.connect();
  } catch {
    throw new Error("Can't reach the test Postgres at 127.0.0.1:5434. Start it with: pnpm db:test:up");
  }
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// The shared database and the enterprise company's own database, both built
// from the same numbered migrations, as `pnpm db:migrate:all` does on Neon.
const DATABASES = [TEST_DATABASE_NAME, TEST_RETAILER_DATABASE_NAME];

export async function setup(): Promise<void> {
  for (const name of DATABASES) {
    // The names are made from letters, digits and _ only, so they are safe to quote here.
    await withServer((server) => server.query(`CREATE DATABASE "${name}"`));
    const client = new Client({ connectionString: testDatabaseUrl(name) });
    client.on("error", () => {});
    await client.connect();
    try {
      await applyMigrations(client, await readMigrations());
      // As `pnpm embed --embedder test` does: the demo company gets its plan's
      // sample policies (shared or enterprise) and its products' embeddings,
      // from the deterministic test embedder, so demo sign-ups and copies have
      // something to search.
      const set = name === TEST_DATABASE_NAME ? "shared" : "enterprise";
      await loadPolicies(client, DEMO_ORG_ID, await readSet(set), testEmbedder());
      await embedProducts(client, testEmbedder());
    } finally {
      await client.end();
    }
  }
}

export async function teardown(): Promise<void> {
  for (const name of DATABASES) {
    await withServer((server) => server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  }
}
