// The operator scripts' one way into the sign-in database (D1), through the
// Cloudflare CLI: `cf d1 raw <database id>`, with real query parameters, so
// no value is ever pasted into the SQL text. --local reads the copy `cf dev`
// uses (.cloudflare/state); without it, the deployed database (needs `cf auth login`).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const CONFIG = path.join(import.meta.dirname, "..", "cloudflare.config.ts");

/** The DB binding's database id, read from cloudflare.config.ts (cf takes ids, not names). */
export function authDatabaseId(): string {
  const text = readFileSync(CONFIG, "utf8");
  const match = /DB:\s*bindings\.d1\(\{[^}]*?id:\s*"([0-9a-f-]{36})"/s.exec(text);
  if (!match) throw new Error("No DB binding with an id in cloudflare.config.ts.");
  return match[1]!;
}

/** Runs one statement and returns its rows as objects. */
export function d1(sql: string, params: string[], remote: boolean): Record<string, unknown>[] {
  const args = ["exec", "cf", "d1", "raw", authDatabaseId(), "--sql", sql, ...(remote ? [] : ["--local"])];
  if (params.length > 0) args.push("--params", ...params);
  const out = execFileSync("pnpm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const [first] = JSON.parse(out) as { results: { columns: string[]; rows: unknown[][] } }[];
  const { columns, rows } = first?.results ?? { columns: [], rows: [] };
  return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])));
}
