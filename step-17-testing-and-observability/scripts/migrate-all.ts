// Applies db/migrations/*.sql to EVERY tenant database: the shared one first,
// then each dedicated (enterprise) database, so all of them stay on the same
// schema version.
//
//   pnpm db:migrate:all                                  # dev: DATABASE_URL + HYPERDRIVE_<NAME>_DATABASE_URL
//   pnpm db:migrate:all --url-env STEP17_DATABASE_URL    # production: STEP17_DATABASE_URL + HYPERDRIVE_<NAME>_STEP17_DATABASE_URL
//
// The dedicated databases are the HYPERDRIVE_<NAME> bindings in cloudflare.config.ts:
// a database the Worker can't reach isn't one of this server's tenant
// databases. Each one's OWNER connection string comes from a variable named
// after its binding (src/tenant-databases.ts). A missing variable stops the run
// before anything is migrated. Connection strings are never printed.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { applyMigrations } from "../src/migrations.ts";
import { dedicatedBindings, ownerUrlEnv, SHARED_BINDING } from "../src/tenant-databases.ts";
import { readMigrations } from "./migrate.ts";

const WORKER_CONFIG = path.join(import.meta.dirname, "..", "cloudflare.config.ts");

export async function tenantDatabases(sharedUrlEnv: string): Promise<{ binding: string; urlEnv: string }[]> {
  const bindings = dedicatedBindings(await readFile(WORKER_CONFIG, "utf8"));
  return [
    { binding: SHARED_BINDING, urlEnv: sharedUrlEnv },
    ...bindings.map((binding) => ({ binding, urlEnv: ownerUrlEnv(binding, sharedUrlEnv) })),
  ];
}

async function migrate(url: string) {
  const client = new Client({ connectionString: url });
  client.on("error", (error: Error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  try {
    const target = (await client.query<{ db: string }>("SELECT current_database() AS db")).rows[0];
    const result = await applyMigrations(client, await readMigrations());
    return { database: target?.db ?? "?", ...result };
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "url-env": { type: "string", default: "DATABASE_URL" } } });
  const databases = await tenantDatabases(values["url-env"]);

  // Check every variable before touching any database, so a run never leaves
  // the shared database ahead of a dedicated one by mistake.
  const missing = databases.filter((d) => !process.env[d.urlEnv]).map((d) => d.urlEnv);
  if (missing.length) throw new Error(`Set these in .env first (owner connection strings): ${missing.join(", ")}`);

  let failed = false;
  for (const { binding, urlEnv } of databases) {
    try {
      const { database, applied, alreadyApplied } = await migrate(process.env[urlEnv]!);
      console.log(
        `${binding} (${urlEnv}, database ${database}): ${alreadyApplied.length} already run; ` +
          (applied.length ? `applied ${applied.join(", ")}` : "nothing new"),
      );
    } catch (error) {
      // Keep going, so one bad database doesn't hide the state of the others, but fail the run.
      failed = true;
      // Some connection errors (an AggregateError while a compute wakes up) have an empty message.
      const reason = error instanceof Error ? error.message || `${error.name} ${(error as { code?: string }).code ?? ""}`.trim() : String(error);
      console.error(`${binding} (${urlEnv}): FAILED: ${reason}`);
    }
  }
  if (failed) throw new Error("At least one tenant database was not migrated. Fix it and run this again; finished migrations are skipped.");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
