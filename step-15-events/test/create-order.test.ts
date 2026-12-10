import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkOrderInput, createOrder, OrderInputError, todayInPakistan } from "../src/create-order";
import { createClient, withDb, type Db } from "../src/db";
import { copyDemoData, DEMO_ORG_ID } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";
import { callToolAs, sendAs, text } from "./helpers";

/**
 * create_order, through the MCP handler as a signed-in user, running as the
 * connector role. Every test writes to its own copy of the demo company, never
 * to the demo company itself, which other test files count.
 */
const owner = createClient(env.TEST_OWNER_DATABASE_URL);
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await owner.query(sql, params)).rows[0] as T;

const shop: TenantContext = { userId: "u_shop", orgId: `org_shop_${crypto.randomUUID().slice(0, 8)}`, role: "member", tier: "shared", requestId: "req_test" };
const rival: TenantContext = { userId: "u_rival", orgId: `org_rival_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
let customerId: number;
let products: { product_id: number; name: string; list_price: number }[];
let rivalCustomerId: number;
let rivalProductId: number;

const orderCount = async (orgId: string) =>
  (await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).n;
const itemCount = async (orgId: string) =>
  (await one<{ n: number }>("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [orgId])).n;

beforeAll(async () => {
  await owner.connect();
  await copyDemoData(owner, shop.orgId);
  await copyDemoData(owner, rival.orgId);
  customerId = (await one<{ id: number }>("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [shop.orgId])).id;
  products = (
    await owner.query(
      "SELECT product_id, name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 3",
      [shop.orgId],
    )
  ).rows;
  // Ids the shop doesn't have, but the rival does.
  rivalCustomerId = (await one<{ id: number }>(
    "SELECT max(customer_id) AS id FROM customers WHERE org_id = $1", [rival.orgId],
  )).id;
  rivalProductId = (await one<{ id: number }>("SELECT max(product_id) AS id FROM products WHERE org_id = $1", [rival.orgId])).id;
  expect(await one("SELECT 1 AS x FROM customers WHERE org_id = $1 AND customer_id = $2", [shop.orgId, rivalCustomerId])).toBeUndefined();
});
afterAll(() => owner.end());

describe("create_order saves a whole order", () => {
  it("saves the order and its lines, numbers it, and copies today's list price into unit_price", async () => {
    const before = (await one<{ id: string }>(
      "SELECT max(order_id) AS id FROM orders WHERE org_id = $1", [shop.orgId],
    )).id;
    const result = await callToolAs(shop, "create_order", {
      customer_id: customerId,
      order_date: "2025-12-30",
      items: [
        { product_id: products[0]!.product_id, quantity: 3 },
        { product_id: products[1]!.product_id, quantity: 1 },
      ],
    });
    expect(result.isError, text(result)).toBeFalsy();
    const order = result.structuredContent;
    expect(order.order_id).toBe(`SO-${Number(before.slice(3)) + 1}`);
    expect(order.lines.map((l: { unit_price: number }) => l.unit_price)).toEqual([products[0]!.list_price, products[1]!.list_price]);
    expect(order.total).toBe(Math.round((3 * products[0]!.list_price + products[1]!.list_price) * 100) / 100);
    expect(text(result)).toMatch(new RegExp(`Saved order ${order.order_id}`));

    const saved = await owner.query(
      "SELECT product_id, quantity, unit_price::float8 AS unit_price FROM order_items WHERE org_id = $1 AND order_id = $2 ORDER BY product_id",
      [shop.orgId, order.order_id],
    );
    expect(saved.rows).toHaveLength(2);
    expect(await one("SELECT order_date::text AS d FROM orders WHERE org_id = $1 AND order_id = $2", [shop.orgId, order.order_id])).toEqual({ d: "2025-12-30" });
  });

  it("keeps the price charged when the catalog price changes later", async () => {
    const product = products[2]!;
    const result = await callToolAs(shop, "create_order", { customer_id: customerId, items: [{ product_id: product.product_id, quantity: 2 }] });
    const orderId = result.structuredContent.order_id;
    await owner.query("UPDATE products SET list_price = list_price + 50 WHERE org_id = $1 AND product_id = $2", [shop.orgId, product.product_id]);
    const kept = await one<{ p: number }>(
      "SELECT unit_price::float8 AS p FROM order_items WHERE org_id = $1 AND order_id = $2", [shop.orgId, orderId],
    );
    expect(kept.p).toBe(product.list_price);
  });

  it("uses today's date in Pakistan when no date is given", async () => {
    const result = await callToolAs(shop, "create_order", { customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] });
    expect(result.structuredContent.order_date).toBe(todayInPakistan());
  });

  it("gives two orders created at the same moment different numbers", async () => {
    const make = () => callToolAs(shop, "create_order", { customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] });
    const [a, b] = await Promise.all([make(), make()]);
    expect(a.isError, text(a)).toBeFalsy();
    expect(b.isError, text(b)).toBeFalsy();
    expect(a.structuredContent.order_id).not.toBe(b.structuredContent.order_id);
  });
});

describe("create_order is all or nothing", () => {
  it("rolls back the order if saving its lines fails part-way", async () => {
    const orders = await orderCount(shop.orgId);
    // Wrap the connection so the line INSERT fails after the order row was inserted.
    const failing = await withDb(
      env.HYPERDRIVE.connectionString,
      async (db) => {
        const sabotaged: Db = {
          query: ((sql: string, params: unknown[]) =>
            sql.trimStart().startsWith("WITH wanted") ? Promise.reject(new Error("planted failure")) : db.query(sql, params)) as Db["query"],
        };
        const date = checkOrderInput({ customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] });
        return createOrder(sabotaged, shop.orgId, { customer_id: customerId, items: [{ product_id: products[0]!.product_id, quantity: 1 }] }, date);
      },
      { readOnly: false },
    ).catch((error: Error) => error);
    expect(failing).toBeInstanceOf(Error);
    expect(await orderCount(shop.orgId)).toBe(orders);
  });

  it("saves nothing when one product of several isn't the company's", async () => {
    const [orders, items] = [await orderCount(shop.orgId), await itemCount(shop.orgId)];
    const result = await callToolAs(shop, "create_order", {
      customer_id: customerId,
      items: [{ product_id: products[0]!.product_id, quantity: 1 }, { product_id: rivalProductId, quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(`No product #${rivalProductId} in your company. Nothing was saved`));
    expect(await orderCount(shop.orgId)).toBe(orders);
    expect(await itemCount(shop.orgId)).toBe(items);
  });
});

describe("create_order refuses bad input with a message that says how to fix it", () => {
  const item = () => ({ product_id: products[0]!.product_id, quantity: 1 });
  const refusal = async (args: Record<string, unknown>) => {
    const body = await sendAs(shop, "tools/call", { name: "create_order", arguments: args }, "create_order");
    const message = body.error?.message ?? (body.result?.isError ? text(body.result) : "");
    expect(message, JSON.stringify(body)).not.toBe("");
    return message;
  };

  it("an unknown customer", async () => {
    expect(await refusal({ customer_id: 2_000_000_000, items: [item()] })).toMatch(/No customer #2000000000 in your company.*get_sales_summary/);
  });

  it("another company's customer gets the same words as a customer nobody has", async () => {
    const theirs = await refusal({ customer_id: rivalCustomerId, items: [item()] });
    const nobodys = await refusal({ customer_id: 2_000_000_000, items: [item()] });
    expect(theirs.replace(String(rivalCustomerId), "N")).toBe(nobodys.replace("2000000000", "N"));
  });

  it("the same product twice", async () => {
    expect(await refusal({ customer_id: customerId, items: [item(), item()] })).toMatch(/more than once.*add up its quantity/);
  });

  it("a date in the future", async () => {
    expect(await refusal({ customer_id: customerId, order_date: "2999-01-01", items: [item()] })).toMatch(/in the future/);
  });

  it("a malformed date, a zero quantity, no items, too many items, or a price the model made up", async () => {
    await refusal({ customer_id: customerId, order_date: "30/12/2025", items: [item()] });
    await refusal({ customer_id: customerId, items: [{ ...item(), quantity: 0 }] });
    await refusal({ customer_id: customerId, items: [] });
    const many = Array.from({ length: 21 }, (_, i) => ({ product_id: i + 1, quantity: 1 }));
    await refusal({ customer_id: customerId, items: many });
    await refusal({ customer_id: customerId, items: [{ ...item(), unit_price: 1 }] });
  });

  it("and saves nothing for any of them", async () => {
    const before = await orderCount(shop.orgId);
    await refusal({ customer_id: customerId, items: [item(), item()] });
    await refusal({ customer_id: 2_000_000_000, items: [item()] });
    expect(await orderCount(shop.orgId)).toBe(before);
  });
});

describe("create_order's description for clients", () => {
  it("is marked as a write that adds rather than destroys, and isn't idempotent", async () => {
    const { result } = await sendAs(shop, "tools/list", {});
    const tool = result!.tools.find((t: { name: string }) => t.name === "create_order");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties)).toEqual(["customer_id", "order_date", "items"]);
  });

  it("never touches the demo company it didn't sign in as", async () => {
    expect(await orderCount(DEMO_ORG_ID)).toBe(304);
  });
});

describe("checkOrderInput", () => {
  it("throws OrderInputError, the error the tool turns into a recoverable message", () => {
    expect(() => checkOrderInput({ customer_id: 1, items: [{ product_id: 1, quantity: 1 }], order_date: "1999-12-31" })).toThrow(OrderInputError);
  });
});
