// Shared by the operator scripts (db:seed:org, db:tenant:set): find a user's
// companies in D1, and find which database a company's data lives in.
import { execFileSync } from "node:child_process";
import { Client } from "pg";
import { DEDICATED_BINDING, ownerUrlEnv } from "../src/tenant-databases.ts";

const D1_NAME = "learn-mcp-step-15-auth";

/** Looks up every company the user belongs to, in the local or deployed auth database. */
export function companiesFor(email: string, remote: boolean): { id: string; name: string }[] {
  // wrangler d1 execute has no query parameters, so the email is checked strictly instead.
  if (!/^[^@\s'"\\]+@[^@\s'"\\]+$/.test(email)) throw new Error(`"${email}" is not an email address.`);
  const sql =
    `SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id ` +
    `JOIN user u ON u.id = m.userId WHERE lower(u.email) = lower('${email}')`;
  const out = execFileSync(
    "pnpm",
    ["exec", "wrangler", "d1", "execute", D1_NAME, remote ? "--remote" : "--local", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const parsed = JSON.parse(out) as { results: { id: string; name: string }[] }[];
  return parsed[0]?.results ?? [];
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (in .env) to the owner connection string first.`);
  return value;
}

export type Placement = { tier: "shared" | "enterprise"; binding: string | null };

/** Reads a company's catalog row from the shared database, as the owner (which bypasses row-level security on Neon). */
export async function placementOf(sharedUrl: string, orgId: string): Promise<Placement> {
  const client = new Client({ connectionString: sharedUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows } = await client.query<{ tier: "shared" | "enterprise"; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0] ? { tier: rows[0].tier, binding: rows[0].database_binding } : { tier: "shared", binding: null };
  } finally {
    await client.end();
  }
}

/** The owner connection string for the database a company lives in, and a label safe to print. */
export async function databaseFor(orgId: string, sharedUrlEnv: string): Promise<{ url: string; label: string }> {
  const sharedUrl = requireEnv(sharedUrlEnv);
  const where = await placementOf(sharedUrl, orgId);
  if (where.tier === "shared") return { url: sharedUrl, label: `the shared database (${sharedUrlEnv})` };
  if (!where.binding || !DEDICATED_BINDING.test(where.binding)) throw new Error(`Company ${orgId} has a bad database binding in the catalog.`);
  const urlEnv = ownerUrlEnv(where.binding, sharedUrlEnv);
  return { url: requireEnv(urlEnv), label: `its own database ${where.binding} (${urlEnv})` };
}
