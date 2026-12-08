import { createHash } from "node:crypto";
import type { ClientBase } from "pg";

/**
 * A small migration runner for the business database (Neon).
 *
 * A migration is a numbered SQL file in db/migrations/, such as
 * 0001_staging_flat_sales.sql. Each one runs once, in number order, inside its
 * own transaction, and is recorded in schema_migrations with a checksum of its
 * text. So every database (your dev branch, step-12, a fresh test database)
 * ends up with the same schema, built the same way.
 *
 * This file has no file-system code, so the same function runs from the
 * command line (scripts/migrate.ts) and inside the Workers test runtime.
 * The D1 auth migrations in migrations/ are separate and run through Wrangler.
 */

export type Migration = { name: string; sql: string };
export type MigrationResult = { applied: string[]; alreadyApplied: string[] };

/** 0001_lower_snake_case.sql: four digits, so files sort in the order they run. */
export const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// Any fixed number works; it only has to be the same for every run of this runner.
const LOCK_ID = 5_052_026;

export function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

/** Checks names and order before anything touches the database. */
function validate(migrations: Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set<string>();
  for (const { name } of sorted) {
    const match = MIGRATION_NAME.exec(name);
    if (!match) throw new Error(`Bad migration file name "${name}". Use 0001_short_name.sql.`);
    const number = match[1]!;
    if (seen.has(number)) throw new Error(`Two migrations share the number ${number}. Renumber one of them.`);
    seen.add(number);
  }
  return sorted;
}

/**
 * Applies every migration that hasn't run yet, in order.
 *
 * Refuses, and changes nothing, when:
 * - a migration that already ran has been edited (its checksum changed),
 * - a migration that ran is missing from the folder,
 * - a new migration is numbered before one that already ran.
 * Fix a mistake with a new migration instead of editing an old one, because
 * other databases have already run the old one.
 */
export async function applyMigrations(client: ClientBase, migrations: Migration[]): Promise<MigrationResult> {
  const ordered = validate(migrations);

  // One runner at a time: a second run waits here instead of applying the same file twice.
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM schema_migrations ORDER BY name",
    );
    const ran = new Map(rows.map((row) => [row.name, row.checksum]));
    const files = new Map(ordered.map((m) => [m.name, m]));

    for (const [name, sum] of ran) {
      const file = files.get(name);
      if (!file) throw new Error(`Migration ${name} ran on this database but is missing from db/migrations/.`);
      if (checksum(file.sql) !== sum) {
        throw new Error(`Migration ${name} was edited after it ran. Put the change in a new migration instead.`);
      }
    }

    const lastRan = rows.at(-1)?.name;
    const pending = ordered.filter((m) => !ran.has(m.name));
    const early = pending.find((m) => lastRan !== undefined && m.name < lastRan);
    if (early) {
      throw new Error(`Migration ${early.name} is numbered before ${lastRan}, which already ran. Give it a higher number.`);
    }

    const applied: string[] = [];
    for (const migration of pending) {
      // The file and its record commit together, or neither does.
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [
          migration.name,
          checksum(migration.sql),
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${migration.name} failed and was rolled back: ${reason}`, { cause: error });
      }
      applied.push(migration.name);
    }
    return { applied, alreadyApplied: [...ran.keys()] };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
