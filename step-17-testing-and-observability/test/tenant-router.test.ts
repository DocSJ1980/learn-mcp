import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, forTenant } from "../src/db";
import { copyDemoData } from "../src/demo-seed";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { dedicatedBindings, ownerUrlEnv } from "../src/tenant-databases";
import {
  createTenantRouter,
  TenantDatabaseMissingError,
  TenantPlacementChangedError,
} from "../src/tenant-router";
import { callToolAs, signUp, text } from "./helpers";

/**
 * The tenant router, against two real databases: the shared one (HYPERDRIVE)
 * and the enterprise company's own (HYPERDRIVE_RETAILER), both built from the
 * same migrations by test/global-setup.ts.
 */

const id = crypto.randomUUID().slice(0, 8);
const shared: TenantContext = { orgId: `org_shared_${id}`, userId: `u_s_${id}`, role: "admin", tier: "shared", requestId: "req_s" };
const retailer: TenantContext = { orgId: `org_retail_${id}`, userId: `u_r_${id}`, role: "admin", tier: "enterprise", requestId: "req_r" };
const ghost: TenantContext = { orgId: `org_ghost_${id}`, userId: `u_g_${id}`, role: "admin", tier: "enterprise", requestId: "req_g" };
const RETAILER_ONLY_ORDER = "SO-ENT-1";

let sharedOwner: Client;
let retailerOwner: Client;

const count = async (client: Client, table: string, orgId: string) =>
  (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0]!.n;

beforeAll(async () => {
  sharedOwner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailerOwner = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([sharedOwner.connect(), retailerOwner.connect()]);

  // The catalog lives in the shared database. The local owner is a superuser,
  // so it writes these rows without a company set (pnpm db:tenant:set on Neon).
  await sharedOwner.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [retailer.orgId]);
  await sharedOwner.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_GHOST')", [ghost.orgId]);

  // Each company's data goes only to its own database.
  await copyDemoData(sharedOwner, shared.orgId);
  await copyDemoData(retailerOwner, retailer.orgId);
  await retailerOwner.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     SELECT $1, $2, min(customer_id), '2026-06-01' FROM customers WHERE org_id = $1`,
    [retailer.orgId, RETAILER_ONLY_ORDER],
  );
  await retailerOwner.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, min(product_id), 1, 100 FROM products WHERE org_id = $1`,
    [retailer.orgId, RETAILER_ONLY_ORDER],
  );
});

afterAll(async () => {
  await Promise.all([sharedOwner.end(), retailerOwner.end()]);
});

describe("placement comes from the tenants catalog", () => {
  it("a company with no catalog row is shared-tier, on HYPERDRIVE", async () => {
    expect(await createTenantRouter(env).placement(shared.orgId)).toEqual({ tier: "shared", binding: "HYPERDRIVE" });
  });

  it("an enterprise company is placed on its own binding", async () => {
    expect(await createTenantRouter(env).placement(retailer.orgId)).toEqual({ tier: "enterprise", binding: "HYPERDRIVE_RETAILER" });
  });

  it("resolveTenant puts the catalog's tier in the context", async () => {
    const user = await signUp("Rehana");
    const claims = { sub: user.userId, org_id: user.personalOrgId };
    expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: true, tenant: { tier: "shared" } });

    await sharedOwner.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [user.personalOrgId]);
    expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: true, tenant: { tier: "enterprise" } });
  });
});

describe("the router sends each company to its own database", () => {
  const databaseOf = async (ctx: TenantContext) =>
    createTenantRouter(env).forTenant(ctx, async (db) => (await db.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d);

  it("shared-tier queries reach the shared database, enterprise ones the dedicated database", async () => {
    const sharedName = (await sharedOwner.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d;
    const retailerName = (await retailerOwner.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d;
    expect(sharedName).not.toBe(retailerName);
    expect(await databaseOf(shared)).toBe(sharedName);
    expect(await databaseOf(retailer)).toBe(retailerName);
  });

  it("sets the company for the transaction on the dedicated database too", async () => {
    const seen = await createTenantRouter(env).forTenant(retailer, async (db) =>
      (await db.query<{ t: string }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t,
    );
    expect(seen).toBe(retailer.orgId);
  });

  it("the same tool code reads the enterprise company's rows from its own database", async () => {
    const result = await callToolAs(retailer, "list_orders", { limit: 5 });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent.orders[0].order_id).toBe(RETAILER_ONLY_ORDER);
  });

  it("an enterprise write lands only in the dedicated database", async () => {
    const before = { shared: await count(sharedOwner, "orders", retailer.orgId), own: await count(retailerOwner, "orders", retailer.orgId) };
    const customer = (await retailerOwner.query<{ id: number }>("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [retailer.orgId])).rows[0]!.id;
    const product = (await retailerOwner.query<{ id: number }>("SELECT min(product_id) AS id FROM products WHERE org_id = $1", [retailer.orgId])).rows[0]!.id;

    const result = await callToolAs(retailer, "create_order", { customer_id: customer, items: [{ product_id: product, quantity: 2 }] });
    expect(result.isError, text(result)).toBeFalsy();
    expect(await count(retailerOwner, "orders", retailer.orgId)).toBe(before.own + 1);
    expect(await count(sharedOwner, "orders", retailer.orgId)).toBe(before.shared);
    expect(before.shared).toBe(0);
  });

  it("each company's rows exist only in its own database", async () => {
    expect(await count(retailerOwner, "orders", shared.orgId)).toBe(0);
    expect(await count(sharedOwner, "orders", retailer.orgId)).toBe(0);
    expect(await count(sharedOwner, "orders", shared.orgId)).toBeGreaterThan(0);
  });
});

describe("the router fails closed", () => {
  it("refuses a catalog binding the Worker doesn't have, and never falls back to the shared database", async () => {
    await expect(createTenantRouter(env).forTenant(ghost, async () => "ran")).rejects.toBeInstanceOf(TenantDatabaseMissingError);
    const result = await callToolAs(ghost, "list_orders", {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it("refuses when the context's tier no longer matches the catalog", async () => {
    const stale: TenantContext = { ...retailer, tier: "shared" };
    await expect(createTenantRouter(env).forTenant(stale, async () => "ran")).rejects.toBeInstanceOf(TenantPlacementChangedError);
    expect((await callToolAs(stale, "list_orders", {})).isError).toBe(true);
  });
});

describe("the tenants catalog is guarded like a business table", () => {
  it("the connector sees only its own company's row, and none with no company set", async () => {
    const asShared = await forTenant({ databaseUrl: env.HYPERDRIVE.connectionString, orgId: shared.orgId }, async (db) =>
      (await db.query("SELECT org_id FROM tenants")).rows,
    );
    expect(asShared).toEqual([]);
    const asRetailer = await forTenant({ databaseUrl: env.HYPERDRIVE.connectionString, orgId: retailer.orgId }, async (db) =>
      (await db.query("SELECT org_id FROM tenants")).rows,
    );
    expect(asRetailer).toEqual([{ org_id: retailer.orgId }]);
  });

  it("the connector can't move a company that has data, or change a tier, not even its own", async () => {
    await expect(
      forTenant(
        { databaseUrl: env.HYPERDRIVE.connectionString, orgId: shared.orgId },
        (db) => db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [shared.orgId]),
        { readOnly: false },
      ),
    ).rejects.toMatchObject({ code: "42501" }); // refused by the 0016 trigger: it already has data
    await expect(
      forTenant(
        { databaseUrl: env.HYPERDRIVE.connectionString, orgId: retailer.orgId },
        (db) => db.query("UPDATE tenants SET tier = 'shared', database_binding = NULL WHERE org_id = $1", [retailer.orgId]),
        { readOnly: false },
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses a binding name that isn't HYPERDRIVE_<NAME>, and a tier without its binding", async () => {
    await expect(sharedOwner.query("INSERT INTO tenants VALUES ('org_bad_1', 'enterprise', 'postgres://x')")).rejects.toMatchObject({ code: "23514" });
    await expect(sharedOwner.query("INSERT INTO tenants VALUES ('org_bad_2', 'enterprise', NULL)")).rejects.toMatchObject({ code: "23514" });
    await expect(sharedOwner.query("INSERT INTO tenants VALUES ('org_bad_3', 'shared', 'HYPERDRIVE_RETAILER')")).rejects.toMatchObject({ code: "23514" });
  });
});

describe("tenant database names for the scripts", () => {
  const sample = `export default defineConfig({
    worker: {
      env: {
        // comment
        HYPERDRIVE: bindings.hyperdrive({ id: "a" }),
        HYPERDRIVE_RETAILER: bindings.hyperdrive({ id: "b" }),
        DB: bindings.d1({ name: "x", id: "c" }),
      },
    },
  });`;

  it("finds every dedicated database binding in cloudflare.config.ts, but not the shared one", () => {
    expect(dedicatedBindings(sample)).toEqual(["HYPERDRIVE_RETAILER"]);
  });

  it("derives each dedicated database's owner variable from the shared one", () => {
    expect(ownerUrlEnv("HYPERDRIVE_RETAILER", "DATABASE_URL")).toBe("HYPERDRIVE_RETAILER_DATABASE_URL");
    expect(ownerUrlEnv("HYPERDRIVE_RETAILER", "STEP17_DATABASE_URL")).toBe("HYPERDRIVE_RETAILER_STEP17_DATABASE_URL");
    expect(() => ownerUrlEnv("HYPERDRIVE", "DATABASE_URL")).toThrow();
  });
});
