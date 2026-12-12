import { forTenant, type Db } from "./db";
import { withSpan } from "./observability";
import { DEDICATED_BINDING, SHARED_BINDING } from "./tenant-databases";
import type { TenantContext, Tier } from "./tenant";

/**
 * The tenant router: the one place that turns a company into a database
 * connection (TENANCY.md).
 *
 * - A shared-tier company (no row in the tenants catalog) goes through the
 *   shared Hyperdrive config, HYPERDRIVE.
 * - An enterprise company goes through the Hyperdrive config named in its
 *   catalog row, which points at its own Neon database.
 *
 * Either way the work runs through forTenant (src/db.ts): one transaction with
 * the company set for that transaction only, under the same row-level
 * security, because every tenant database runs the same migrations. So a
 * routing mistake finds no rows instead of the wrong ones.
 *
 * Tools never see this. They get a Db from runSales in server.ts and can't
 * tell, or choose, which database it is.
 */

export type Placement = { tier: Tier; binding: string };

/** The company's catalog row names a database this Worker has no binding for. Never falls back to the shared one. */
export class TenantDatabaseMissingError extends Error {
  constructor(binding: string) {
    super(`This company's database (${binding}) is not configured on this server.`);
    this.name = "TenantDatabaseMissingError";
  }
}

/** The tier changed between the start of the request and its database call. Refuse rather than guess. */
export class TenantPlacementChangedError extends Error {
  constructor() {
    super("This company's database tier changed during the request.");
    this.name = "TenantPlacementChangedError";
  }
}

export type TenantRouter = {
  /** Where the company's data lives, read from the catalog at most once per request. */
  placement(orgId: string): Promise<Placement>;
  /** Runs `work` in one transaction on the company's database, with the company set. */
  forTenant<T>(ctx: TenantContext, work: (db: Db) => Promise<T>, options?: { readOnly?: boolean }): Promise<T>;
};

/** Reads the company's own catalog row from the shared database, under row-level security. */
export async function readPlacement(sharedUrl: string, orgId: string): Promise<Placement> {
  const rows = await forTenant({ databaseUrl: sharedUrl, orgId }, async (db) => {
    const result = await db.query<{ tier: Tier; database_binding: string | null }>(
      "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
      [orgId],
    );
    return result.rows;
  });
  const row = rows[0];
  if (!row || row.tier === "shared") return { tier: "shared", binding: SHARED_BINDING };
  if (!row.database_binding || !DEDICATED_BINDING.test(row.database_binding)) {
    throw new TenantDatabaseMissingError(String(row.database_binding));
  }
  return { tier: "enterprise", binding: row.database_binding };
}

function isHyperdrive(value: unknown): value is Hyperdrive {
  return typeof value === "object" && value !== null && typeof (value as Hyperdrive).connectionString === "string";
}

/** The Hyperdrive connection string for a placement. A missing binding is an error, never the shared database. */
export function connectionFor(env: Env, placement: Placement): string {
  if (placement.tier === "shared") return env.HYPERDRIVE.connectionString;
  const binding = (env as unknown as Record<string, unknown>)[placement.binding];
  if (placement.binding === SHARED_BINDING || !isHyperdrive(binding)) throw new TenantDatabaseMissingError(placement.binding);
  return binding.connectionString;
}

/**
 * A router for one request. Built per request (index.ts and mcp.ts), so its
 * small placement memo never outlives the request or reaches another caller.
 */
export function createTenantRouter(env: Env): TenantRouter {
  const placements = new Map<string, Promise<Placement>>();
  const placement = (orgId: string): Promise<Placement> => {
    let found = placements.get(orgId);
    if (!found) {
      found = readPlacement(env.HYPERDRIVE.connectionString, orgId);
      placements.set(orgId, found);
    }
    return found;
  };
  return {
    placement,
    async forTenant(ctx, work, options) {
      const where = await placement(ctx.orgId);
      if (where.tier !== ctx.tier) throw new TenantPlacementChangedError();
      const databaseUrl = connectionFor(env, where);
      // One line per transaction saying which database the company reached,
      // for `pnpm exec cf observability tail --worker learn-mcp-step-17` and Workers Logs. Ids and the binding name only:
      // never a connection string, a query or a row.
      console.log(JSON.stringify({ event: "tenant_db", org: ctx.orgId, tier: where.tier, binding: where.binding, request: ctx.requestId }));
      // Step 17: one span per transaction, so a trace shows the time spent
      // waiting for and talking to Neon (through Hyperdrive) under each tool call.
      return withSpan(
        "db.transaction",
        { "stockroom.org": ctx.orgId, "stockroom.request": ctx.requestId, "db.binding": where.binding, "db.tier": where.tier, "db.read_only": options?.readOnly ?? true },
        () => forTenant({ databaseUrl, orgId: ctx.orgId }, work, options),
      );
    },
  };
}

export function isTenantRouter(value: unknown): value is TenantRouter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TenantRouter).placement === "function" &&
    typeof (value as TenantRouter).forTenant === "function"
  );
}
