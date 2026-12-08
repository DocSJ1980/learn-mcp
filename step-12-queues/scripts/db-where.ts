// Shows which tenant database holds each company's data: for every tenant
// database (the shared one and each HYPERDRIVE_<NAME>), the companies that have
// orders there, with counts and their latest order, plus the tenants catalog.
//
//   pnpm db:where --remote --url-env STEP12_DATABASE_URL   # production (company names from the deployed D1)
//   pnpm db:where                                          # dev branches (names from the local D1)
//
// Owner connections, read only. Prints company ids, names and counts: no rows,
// no customer data, no connection strings.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { requireEnv } from "./companies.ts";
import { tenantDatabases } from "./migrate-all.ts";

function companyNames(remote: boolean): Map<string, string> {
  try {
    const out = execFileSync(
      "pnpm",
      ["exec", "wrangler", "d1", "execute", "learn-mcp-step-12-auth", remote ? "--remote" : "--local", "--json", "--command", `SELECT "id", "name" FROM "organization"`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const rows = (JSON.parse(out) as { results: { id: string; name: string }[] }[])[0]?.results ?? [];
    return new Map(rows.map((r) => [r.id, r.name]));
  } catch {
    return new Map();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "url-env": { type: "string", default: "DATABASE_URL" }, remote: { type: "boolean", default: false } } });
  const names = companyNames(values.remote);
  const label = (id: string) => (names.get(id) ? `${names.get(id)} (${id})` : id);

  for (const { binding, urlEnv } of await tenantDatabases(values["url-env"])) {
    const client = new Client({ connectionString: requireEnv(urlEnv) });
    client.on("error", () => {});
    await client.connect();
    try {
      const host = new URL(requireEnv(urlEnv)).hostname;
      const { rows } = await client.query<{ org_id: string; orders: number; latest: string }>(
        `SELECT org_id, count(*)::int AS orders, max(order_date)::text AS latest FROM orders
          WHERE org_id <> 'org_demo_stockroom' GROUP BY org_id ORDER BY org_id`,
      );
      console.log(`\n${binding}  (${urlEnv}, host ${host})`);
      if (rows.length === 0) console.log("  no company orders here yet");
      for (const r of rows) console.log(`  ${label(r.org_id)}: ${r.orders} orders, latest ${r.latest}`);
      if (binding === "HYPERDRIVE") {
        const catalog = await client.query<{ org_id: string; tier: string; database_binding: string }>(
          "SELECT org_id, tier, database_binding FROM tenants ORDER BY org_id",
        );
        console.log("  tenants catalog:", catalog.rows.length ? "" : "empty (every company is shared-tier)");
        for (const c of catalog.rows) console.log(`    ${label(c.org_id)} → ${c.tier} on ${c.database_binding}`);
      }
    } finally {
      await client.end();
    }
  }
}

main().catch((error: unknown) => {
  // A compute waking up can fail with an AggregateError that has no message: say so.
  console.error(error instanceof Error ? error.message || `${error.name} (the database may be waking up: run it again)` : error);
  process.exitCode = 1;
});
