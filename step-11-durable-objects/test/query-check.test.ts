import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerQuestion, QUESTION_NAMES } from "../src/business-questions";
import { COMPARISON_NAMES, compareDesigns } from "../src/compare-designs";
import { checkOrderInput, createOrder } from "../src/create-order";
import { createClient, forTenant, type Db } from "../src/db";
import { listOrders } from "../src/orders";
import { salesSummary } from "../src/sales-summary";
import { describeSchema } from "../src/schema-description";
import { makeTwoCompanies, type TwoCompanies } from "./two-companies";

/**
 * The query check (book lessons 19.9 and 19.12): does every tool's SQL name the
 * company itself, as well as relying on the policy?
 *
 * The data matrix can't tell. If a query forgets `org_id = $1`, row-level
 * security still hides the other company's rows, so the answer is right and
 * the matrix passes. But the query has lost its second lock: switch caching on,
 * or drop a policy, and it leaks.
 *
 * So this runs each tool's own query functions twice for company A:
 * - as the Worker runs them: the connector role, inside forTenant, under the policies;
 * - as the owner, a role that BYPASSES row-level security (the local superuser),
 *   so the only thing keeping B's rows out is the query's own company filter.
 * The two must be identical. A query without its own filter returns B's rows
 * too in the second run, and the test fails.
 */
let owner: Client;
let co: TwoCompanies;

/** Runs `work` as the owner, which skips the policies, in a transaction that is always rolled back. */
async function asBypassingOwner<T>(work: (db: Db) => Promise<T>): Promise<T> {
  await owner.query("BEGIN");
  try {
    return await work(owner);
  } finally {
    await owner.query("ROLLBACK");
  }
}

/** Runs `work` as the Worker does, then rolls back if it wrote anything, so both runs start equal. */
async function asWorker<T>(work: (db: Db) => Promise<T>, write = false): Promise<T> {
  const ctx = { databaseUrl: env.HYPERDRIVE.connectionString, orgId: co.a.orgId };
  if (!write) return forTenant(ctx, work);
  const undo = new Error("rollback");
  let value: T | undefined;
  await forTenant(ctx, async (db) => {
    value = await work(db);
    throw undo; // forTenant rolls back on any error
  }, { readOnly: false }).catch((error) => {
    if (error !== undo) throw error;
  });
  return value as T;
}

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
  // Confirm the premise: this role really does skip row-level security.
  const { rows } = await owner.query<{ skips: boolean }>("SELECT rolsuper OR rolbypassrls AS skips FROM pg_roles WHERE rolname = current_user");
  expect(rows[0]!.skips).toBe(true);
  co = await makeTwoCompanies(owner);
});
afterAll(() => owner.end());

const same = async <T>(work: (db: Db) => Promise<T>) => {
  const [worker, bypass] = [await asWorker(work), await asBypassingOwner(work)];
  expect(bypass).toEqual(worker);
};

describe("every tool query names its company, even with row-level security out of the way", () => {
  const A = () => co.a.orgId;

  it("describe_schema", () => same((db) => describeSchema(db, A(), true)));

  it.each(QUESTION_NAMES)("answer_business_question: %s", (question) =>
    same((db) => answerQuestion(db, A(), question, { year: null, limit: 20 })));

  it.each(COMPARISON_NAMES)("compare_designs: %s", (question) => same((db) => compareDesigns(db, A(), question)));

  it.each(["month", "product", "customer"] as const)("get_sales_summary by %s", (group_by) =>
    same((db) => salesSummary(db, A(), { group_by, limit: 24 })));

  it("list_orders, every page, and each filter", async () => {
    let cursor: string | undefined;
    do {
      const args = { limit: 50, ...(cursor ? { cursor } : {}) };
      const page = await asWorker((db) => listOrders(db, A(), args));
      expect(await asBypassingOwner((db) => listOrders(db, A(), args))).toEqual(page);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    const customer = (await owner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [A()])).rows[0].id;
    const product = (await owner.query("SELECT min(product_id) AS id FROM products WHERE org_id = $1", [A()])).rows[0].id;
    await same((db) => listOrders(db, A(), { limit: 50, customer_id: customer }));
    await same((db) => listOrders(db, A(), { limit: 50, product_id: product, from: "2025-01-01", to: "2025-12-31" }));
  });

  it("create_order: the same order number, customer and prices (both runs rolled back)", async () => {
    const customer = (await owner.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [A()])).rows[0].id;
    const products = (await owner.query("SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 2", [A()])).rows;
    const args = { customer_id: customer, items: products.map((p) => ({ product_id: p.product_id, quantity: 2 })) };
    const date = checkOrderInput(args);
    const worker = await asWorker((db) => createOrder(db, A(), args, date), true);
    const bypass = await asBypassingOwner((db) => createOrder(db, A(), args, date));
    // B holds SO-9999: a numbering query without the company would give SO-10000 here.
    expect(bypass).toEqual(worker);
  });
});
