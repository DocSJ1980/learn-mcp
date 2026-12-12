// Puts a company on a tier: writes its row in the tenants catalog (migration 0008).
//
//   pnpm db:tenant:set --email buyer@retailer.test --remote --tier enterprise --binding HYPERDRIVE_RETAILER --url-env STEP16_DATABASE_URL
//   pnpm db:tenant:set --org <organization id> --tier shared
//
// Only the platform operator runs this, as the owner role: the Worker's
// connector role may read its own company's row but never change it.
//
// Changing a tier does NOT move data. So the script refuses when the company
// already has business rows in the database it would leave, rather than
// strand them: move a company while it is new, before it is seeded. The new
// database must already be migrated (pnpm db:migrate:all) and bound in
// cloudflare.config.ts. Connection strings are never printed.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { dedicatedBindings, ownerUrlEnv } from "../src/tenant-databases.ts";
import { companiesFor, databaseFor, requireEnv } from "./companies.ts";

const WORKER_CONFIG = path.join(import.meta.dirname, "..", "cloudflare.config.ts");

async function withClient<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Business rows the company has in one database (the owner bypasses row-level security on Neon). */
async function businessRows(url: string, orgId: string): Promise<number> {
  return withClient(url, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM categories WHERE org_id = $1) + (SELECT count(*) FROM customers WHERE org_id = $1)
            + (SELECT count(*) FROM products WHERE org_id = $1) + (SELECT count(*) FROM orders WHERE org_id = $1) AS n`,
      [orgId],
    );
    return Number(rows[0]?.n ?? 0);
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      org: { type: "string" },
      email: { type: "string" },
      remote: { type: "boolean", default: false },
      tier: { type: "string" },
      binding: { type: "string" },
      "url-env": { type: "string", default: "DATABASE_URL" },
    },
  });
  const tier = values.tier;
  if (tier !== "shared" && tier !== "enterprise") throw new Error("Pass --tier shared or --tier enterprise.");
  const sharedUrlEnv = values["url-env"];
  const sharedUrl = requireEnv(sharedUrlEnv);

  let binding: string | null = null;
  if (tier === "enterprise") {
    binding = values.binding ?? "";
    const declared = dedicatedBindings(await readFile(WORKER_CONFIG, "utf8"));
    if (!declared.includes(binding)) {
      throw new Error(`--binding must be one of the dedicated databases in cloudflare.config.ts: ${declared.join(", ") || "(none)"}.`);
    }
    requireEnv(ownerUrlEnv(binding, sharedUrlEnv)); // the new database must be reachable for the check below
  } else if (values.binding) {
    throw new Error("A shared-tier company has no binding; leave out --binding.");
  }

  let companies: { id: string; name: string }[];
  if (values.org) companies = [{ id: values.org, name: values.org }];
  else if (values.email) {
    companies = companiesFor(values.email, values.remote);
    if (companies.length !== 1) {
      throw new Error(`That email belongs to ${companies.length} companies. Pass --org with one of: ${companies.map((c) => c.id).join(", ")}`);
    }
  } else throw new Error("Pass --email <sign-in email> (add --remote for the deployed server) or --org <id>.");
  const company = companies[0]!;

  const from = await databaseFor(company.id, sharedUrlEnv);
  const to = tier === "shared" ? sharedUrl : requireEnv(ownerUrlEnv(binding!, sharedUrlEnv));
  if (from.url !== to && (await businessRows(from.url, company.id)) > 0) {
    throw new Error(
      `${company.name} (${company.id}) already has business rows in ${from.label}. Changing its tier would strand them; ` +
        "this script doesn't move data. Use a new company, or move its rows first.",
    );
  }

  await withClient(sharedUrl, async (client) => {
    if (tier === "shared") {
      await client.query("DELETE FROM tenants WHERE org_id = $1", [company.id]);
    } else {
      await client.query(
        `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
        [company.id, binding],
      );
    }
  });
  console.log(`${company.name} (${company.id}) is now ${tier}${binding ? ` on ${binding}` : ""}, in the catalog of ${sharedUrlEnv}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
