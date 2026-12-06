// Where the test run's own database lives. Read in Node by vitest.config.ts and
// test/global-setup.ts, which run in the same process, so both see one name.

/** The test server's maintenance database, used only to create and drop the run's database. */
export const TEST_SERVER_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/postgres";

// One database per run, named once and shared through the environment.
process.env.LEARN_MCP_TEST_DB ??= `learn_mcp_test_${Date.now()}_${process.pid}`;
export const TEST_DATABASE_NAME = process.env.LEARN_MCP_TEST_DB;

/**
 * A second database for the run: the enterprise company's own database, as
 * HYPERDRIVE_RETAILER is in production. Same server, same migrations.
 */
export const TEST_RETAILER_DATABASE_NAME = `${TEST_DATABASE_NAME}_retailer`;
export const TEST_RETAILER_BINDING = "HYPERDRIVE_RETAILER";

/** The connector role from migration 0006: what the Worker connects as, through Hyperdrive. */
export const CONNECTOR_ROLE = "stockroom_app";

/**
 * The run's own database, as the owner (the server's superuser). Only migrations
 * and test set-up use it, as the owner role does on Neon. The local server uses
 * trust auth, so no password is needed.
 */
export function testDatabaseUrl(name: string = TEST_DATABASE_NAME): string {
  const url = new URL(TEST_SERVER_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * The run's own database, as the connector role: what the Worker's Hyperdrive
 * binding points at in tests. Miniflare refuses a Hyperdrive string without a
 * password, and the local server's trust auth ignores it, so it is a dummy.
 */
export function testConnectorUrl(name: string = TEST_DATABASE_NAME): string {
  const url = new URL(testDatabaseUrl(name));
  url.username = CONNECTOR_ROLE;
  url.password = "local-test-server-ignores-this";
  return url.toString();
}

/** The provisioner role from migration 0010: what demo sign-ups seed as. */
export const PROVISIONER_ROLE = "stockroom_provisioner";

export function testProvisionerUrl(name: string = TEST_DATABASE_NAME): string {
  const url = new URL(testDatabaseUrl(name));
  url.username = PROVISIONER_ROLE;
  url.password = "local-test-server-ignores-this";
  return url.toString();
}
