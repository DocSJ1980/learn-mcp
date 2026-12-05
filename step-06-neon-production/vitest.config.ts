import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testConnectorUrl, testDatabaseUrl } from "./test/test-database.ts";

// Runs the tests inside the Workers runtime (workerd), using this step's wrangler config.
// The D1 migrations are read here, in Node, and applied inside the runtime by
// test/setup.ts, so every test file starts with the auth tables in place.
// test/global-setup.ts creates this run's own Postgres database and migrates it.
// Wrangler insists on a local connection string for the HYPERDRIVE binding when
// it reads wrangler.jsonc. Set it here, before anything else can supply one, so
// the tests can never pick up the step-06-dev string from .env and touch Neon.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testConnectorUrl();

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The tests run against http://localhost, and the
            // secret signs nothing outside this test run.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The run's own local database as the owner, never Neon. Only test
            // set-up (seeding, migration tests) uses it; the Worker never does.
            TEST_OWNER_DATABASE_URL: testDatabaseUrl(),
          },
          // The Worker's Hyperdrive binding, pointed at the run's own database as
          // the connector role (stockroom_app), so every tool runs with exactly
          // the rights it has in production.
          hyperdrives: { HYPERDRIVE: testConnectorUrl() },
        },
      }),
    ],
    test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"] },
  };
});
