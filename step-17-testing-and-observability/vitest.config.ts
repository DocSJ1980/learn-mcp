import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_RETAILER_BINDING, TEST_RETAILER_DATABASE_NAME, testConnectorUrl, testDatabaseUrl } from "./test/test-database.ts";

// Runs the tests inside the Workers runtime (workerd), using this step's
// cloudflare.config.ts (config: true), the same file cf builds and deploys from.
// The D1 migrations are read here, in Node, and applied inside the runtime by
// test/setup.ts, so every test file starts with the auth tables in place.
// test/global-setup.ts creates this run's own Postgres database and migrates it.
// The runtime insists on a local connection string for each Hyperdrive binding
// when it reads the config. Set it here, before anything else can supply one, so
// the tests can never pick up the step-17-dev string from .env and touch Neon.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testConnectorUrl();
process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${TEST_RETAILER_BINDING}`] = testConnectorUrl(TEST_RETAILER_DATABASE_NAME);

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No remote bindings: the AI binding is never proxied to Cloudflare, so
        // the tests and CI need no network and no Cloudflare login. Searches use
        // the deterministic test embedder instead (EMBEDDINGS below).
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values. The tests run against http://localhost, and the
            // secret signs nothing outside this test run.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Seals confirmations of destructive tools in this test run only (step 16).
            CONFIRM_SECRET: "test-only-confirm-key-not-used-anywhere-else-0123456789",
            // The run's own local database as the owner, never Neon. Only test
            // set-up (seeding, migration tests) uses it; the Worker never does.
            // The fake identity provider in test/fake-idp.ts, approved for SSO.
            SSO_IDP_ORIGINS: "https://idp.example.test",
            // Off by default, so new test companies start empty as the tests
            // expect; test/demo-mode.test.ts switches it on for itself.
            DEMO_MODE: "false",
            // test-lexicon-v1 (src/embeddings.ts) instead of bge-m3 on Workers AI.
            EMBEDDINGS: "test",
            // Step 15: fixed DNS answers for webhook hosts (src/webhooks.ts), no network.
            WEBHOOK_DNS: "test",
            TEST_OWNER_DATABASE_URL: testDatabaseUrl(),
            // The enterprise company's own database, as the owner, for set-up only.
            TEST_RETAILER_OWNER_DATABASE_URL: testDatabaseUrl(TEST_RETAILER_DATABASE_NAME),
          },
          // The Worker's Hyperdrive binding, pointed at the run's own database as
          // the connector role (stockroom_app), so every tool runs with exactly
          // the rights it has in production.
          // HYPERDRIVE_RETAILER is the enterprise company's own database, the same
          // way, so the tenant router is tested against two real databases.
          hyperdrives: {
            HYPERDRIVE: testConnectorUrl(),
            [TEST_RETAILER_BINDING]: testConnectorUrl(TEST_RETAILER_DATABASE_NAME),
          },
        },
      }),
    ],
    test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"] },
  };
});
