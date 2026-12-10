// Copies the demo company's sales data into your own company, so your
// signed-in account sees it in Claude and ChatGPT.
//
//   pnpm db:seed:org --email you@example.com --remote     # find your company in the deployed D1
//   pnpm db:seed:org --email alice@stockroom.test          # ...or in the local D1 (pnpm dev)
//   pnpm db:seed:org --org <organization id>               # if you already know the id
//   add --url-env STEP15_DATABASE_URL to write to another Neon branch than DATABASE_URL
//
// Each company is seeded in the database the tenants catalog says it lives in:
// the shared database, or an enterprise company's own (HYPERDRIVE_<NAME>_DATABASE_URL,
// or HYPERDRIVE_<NAME>_STEP15_DATABASE_URL with --url-env STEP15_DATABASE_URL).
//
// Sign in to this step's server once first: Better Auth creates your company
// (and its id) at sign-up. If you belong to several companies, every one of
// them is seeded. The connection string is never printed.
import { parseArgs } from "node:util";
import { Client } from "pg";
import { copyDemoData } from "../src/demo-seed.ts";
import { companiesFor, databaseFor } from "./companies.ts";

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

  for (const company of companies) {
    const target = await databaseFor(company.id, values["url-env"]);
    const client = new Client({ connectionString: target.url });
    client.on("error", (error: Error) => console.error(`Connection error: ${error.message}`));
    await client.connect();
    try {
      const copied = await copyDemoData(client, company.id);
      console.log(`${company.name} (${company.id}) in ${target.label}: copied`, copied);
    } finally {
      await client.end();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
