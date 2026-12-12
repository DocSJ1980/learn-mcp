/**
 * Names of the tenant databases, shared by the Worker (src/tenant-router.ts) and
 * the scripts (pnpm db:migrate:all, db:tenant:set, db:seed:org). No Node or
 * Workers imports, so both can use it.
 *
 * - The shared database is the Worker's HYPERDRIVE binding.
 * - Each dedicated (enterprise) database is its own Hyperdrive binding named
 *   HYPERDRIVE_<NAME>, declared in cloudflare.config.ts and named in the tenants
 *   catalog (migration 0008).
 */

export const SHARED_BINDING = "HYPERDRIVE";

/** The same rule as the tenants.database_binding CHECK in migration 0008. */
export const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]{1,50}$/;

/**
 * The dedicated database bindings declared in cloudflare.config.ts. A dedicated
 * database exists for this server only if the Worker can reach it, so this
 * list (not the catalog) is what migrations run across.
 */
export function dedicatedBindings(cloudflareConfig: string): string[] {
  // cloudflare.config.ts declares each one as `HYPERDRIVE_<NAME>: bindings.hyperdrive({...})`.
  const names = [...cloudflareConfig.matchAll(/\b([A-Z0-9_]+)\s*:\s*bindings\.hyperdrive\(/g)].map((m) => m[1]!);
  return [...new Set(names.filter((name) => DEDICATED_BINDING.test(name)))].sort();
}

/**
 * The environment variable that holds a dedicated database's OWNER connection
 * string for scripts, from the shared one's: with the shared database in
 * DATABASE_URL, HYPERDRIVE_RETAILER's is in HYPERDRIVE_RETAILER_DATABASE_URL;
 * with STEP16_DATABASE_URL, in HYPERDRIVE_RETAILER_STEP16_DATABASE_URL.
 */
export function ownerUrlEnv(binding: string, sharedUrlEnv: string): string {
  if (!DEDICATED_BINDING.test(binding)) throw new Error(`"${binding}" is not a dedicated database binding (HYPERDRIVE_<NAME>).`);
  return `${binding}_${sharedUrlEnv}`;
}
