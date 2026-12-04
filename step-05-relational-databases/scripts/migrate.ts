// Applies db/migrations/*.sql to a Postgres database, in order, once each.
//
//   pnpm db:migrate                         # DATABASE_URL from .dev.vars (your step-05-dev branch)
//   pnpm db:migrate --url-env STEP05_DATABASE_URL   # the step-05 branch the deployed server reads
//
// Node runs this TypeScript file directly (type stripping, Node 24+). The
// connection string comes from an environment variable and is never printed.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { applyMigrations, type Migration } from "../src/migrations.ts";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

export async function readMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(path.join(dir, name), "utf8") })));
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "url-env": { type: "string", default: "DATABASE_URL" } } });
  const variable = values["url-env"];
  const url = process.env[variable];
  if (!url) throw new Error(`Set ${variable} (in .dev.vars) to the Neon connection string first.`);

  const client = new Client({ connectionString: url });
  client.on("error", (error: Error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  try {
    const target = (await client.query<{ db: string }>("SELECT current_database() AS db")).rows[0]?.db;
    const { applied, alreadyApplied } = await applyMigrations(client, await readMigrations());
    console.log(`Database ${target}: ${alreadyApplied.length} migration(s) had already run.`);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing new to apply.");
  } finally {
    await client.end();
  }
}

// Run only from the command line, so tests can import readMigrations.
if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
