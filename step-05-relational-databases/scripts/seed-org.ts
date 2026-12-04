// Copies the demo company's sales data into your own company, so your
// signed-in account sees it in Claude and ChatGPT.
//
//   pnpm db:seed:org --email you@example.com --remote     # find your company in the deployed D1
//   pnpm db:seed:org --email alice@stockroom.test          # ...or in the local D1 (pnpm dev)
//   pnpm db:seed:org --org <organization id>               # if you already know the id
//   add --url-env STEP05_DATABASE_URL to write to another Neon branch than DATABASE_URL
//
// Sign in to this step's server once first: Better Auth creates your company
// (and its id) at sign-up. If you belong to several companies, every one of
// them is seeded. The connection string is never printed.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { copyDemoData } from "../src/demo-seed.ts";

const D1_NAME = "learn-mcp-step-05-auth";

/** Looks up every company the user belongs to, in the local or deployed auth database. */
function companiesFor(email: string, remote: boolean): { id: string; name: string }[] {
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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      org: { type: "string" },
      email: { type: "string" },
      remote: { type: "boolean", default: false },
      "url-env": { type: "string", default: "DATABASE_URL" },
    },
  });

  let companies: { id: string; name: string }[];
  if (values.org) companies = [{ id: values.org, name: values.org }];
  else if (values.email) companies = companiesFor(values.email, values.remote);
  else throw new Error("Pass --email <your sign-in email> (add --remote for the deployed server) or --org <id>.");
  if (companies.length === 0) {
    throw new Error("No company found for that email. Sign in to this step's server once, then run this again.");
  }

  const url = process.env[values["url-env"]];
  if (!url) throw new Error(`Set ${values["url-env"]} (in .dev.vars) to the Neon connection string first.`);
  const client = new Client({ connectionString: url });
  client.on("error", (error: Error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  try {
    for (const company of companies) {
      const copied = await copyDemoData(client, company.id);
      console.log(`${company.name} (${company.id}): copied`, copied);
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
