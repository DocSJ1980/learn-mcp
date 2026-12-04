import { applyD1Migrations, env } from "cloudflare:test";

// Apply the Better Auth schema to the test D1 database before any test runs.
// applyD1Migrations skips migrations that are already applied.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
