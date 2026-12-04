// Where the test run's own database lives. Read in Node by vitest.config.ts and
// test/global-setup.ts, which run in the same process, so both see one name.

/** The test server's maintenance database, used only to create and drop the run's database. */
export const TEST_SERVER_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/postgres";

// One database per run, named once and shared through the environment.
process.env.LEARN_MCP_TEST_DB ??= `learn_mcp_test_${Date.now()}_${process.pid}`;
export const TEST_DATABASE_NAME = process.env.LEARN_MCP_TEST_DB;

/** The connection string of the run's own database. */
export function testDatabaseUrl(): string {
  const url = new URL(TEST_SERVER_URL);
  url.pathname = `/${TEST_DATABASE_NAME}`;
  return url.toString();
}
