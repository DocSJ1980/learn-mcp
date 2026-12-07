// Shows who is connected to a Neon branch right now: evidence that the deployed
// Worker reaches Neon through Hyperdrive, as the connector role.
//
//   pnpm db:sessions                                   # your step-11-dev branch (DATABASE_URL)
//   pnpm db:sessions --url-env STEP11_DATABASE_URL     # the step-11 production branch
//
// What to look for after using the server in Claude or ChatGPT: sessions for
// stockroom_app (never neondb_owner) from Cloudflare addresses, a few of them,
// that stay open between your tool calls (backend_start older than your last
// call). That is Hyperdrive's pool: it keeps warm connections to Neon and lends
// one to each request, instead of the Worker opening a new one every time.
//
// It prints connection details only: no rows, no query text, no connection string.
import { parseArgs } from "node:util";
import { Client } from "pg";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "url-env": { type: "string", default: "DATABASE_URL" } } });
  const url = process.env[values["url-env"]];
  if (!url) throw new Error(`Set ${values["url-env"]} (in .env) to the Neon owner connection string first.`);

  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT usename AS role, coalesce(nullif(application_name, ''), '-') AS application,
              host(client_addr) AS from_address, state,
              to_char(backend_start AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI:SS') AS connected_since_pkt,
              to_char(state_change AT TIME ZONE 'Asia/Karachi', 'HH24:MI:SS') AS last_used_pkt
         FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        ORDER BY usename, backend_start`,
    );
    if (rows.length === 0) console.log("No other sessions right now. Call a tool in Claude or ChatGPT, then run this again.");
    else console.table(rows);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
