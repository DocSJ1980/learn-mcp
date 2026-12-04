import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabaseUrl } from "./test/test-database.ts";

// Runs the tests inside the Workers runtime (workerd), using this step's wrangler config.
// The D1 migrations are read here, in Node, and applied inside the runtime by
// test/setup.ts, so every test file starts with the auth tables in place.
// test/global-setup.ts creates this run's own Postgres database and migrates it.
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
            // The run's own local database, never Neon.
            DATABASE_URL: testDatabaseUrl(),
          },
        },
      }),
    ],
    test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"] },
  };
});
