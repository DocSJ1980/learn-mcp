import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/business-questions";
import { COMPARISON_NAMES } from "../src/compare-designs";
import { createClient } from "../src/db";
import { copyDemoData, DEMO_ORG_ID } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";
import { callToolAs, sendAs, text } from "./helpers";

/**
 * The three read-only sales tools, called through the MCP handler as a
 * signed-in user, against this run's own Postgres with the real migrations.
 */
const demo: TenantContext = { userId: "u_demo", orgId: DEMO_ORG_ID, role: "member", tier: "shared", requestId: "req_test" };
const smaller: TenantContext = { userId: "u_small", orgId: `org_small_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
const empty: TenantContext = { userId: "u_empty", orgId: `org_empty_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
const DEMO_REVENUE = 5_382_260;

const client = createClient(env.TEST_OWNER_DATABASE_URL);
beforeAll(async () => {
  // A second company with a copy of the data, minus its first 100 orders,
  // so its answers must differ from the demo company's.
  await client.connect();
  await copyDemoData(client, smaller.orgId);
  await client.query("DELETE FROM orders WHERE org_id = $1 AND order_id < 'SO-1100'", [smaller.orgId]);
});
afterAll(() => client.end());

const SALES_TOOLS = ["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary"];

describe("the sales tools are safe by design", () => {
  it("are listed as read-only", async () => {
    const { result } = await sendAs(demo, "tools/list", {});
    const tools = result!.tools.filter((t: { name: string }) => SALES_TOOLS.includes(t.name));
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([...SALES_TOOLS].sort());
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });

  it("take no SQL, table name or company id: only fixed choices and small numbers", async () => {
    const { result } = await sendAs(demo, "tools/list", {});
    for (const tool of result!.tools.filter((t: { name: string }) => SALES_TOOLS.includes(t.name))) {
      for (const [name, schema] of Object.entries<Record<string, unknown>>(tool.inputSchema.properties ?? {})) {
        expect(name).not.toMatch(/sql|query|table|org|company|tenant|user/i);
        // Every input is an enum, a boolean, a bounded integer, a date, or a short
        // string with a fixed alphabet (the list_orders cursor): nothing free-form.
        const bounded =
          schema.enum ??
          (schema.type === "boolean" ? true : undefined) ??
          schema.maximum ??
          (schema.format === "date" ? true : undefined) ??
          (schema.pattern && schema.maxLength ? true : undefined);
        expect(bounded, `${tool.name}.${name}`).toBeDefined();
      }
    }
  });

  it("refuses a question that isn't on the list", async () => {
    const body = await sendAs(demo, "tools/call", { name: "answer_business_question", arguments: { question: "DROP TABLE orders" } }, "answer_business_question");
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(body.result?.structuredContent).toBeUndefined();
  });
});

describe("describe_schema", () => {
  it("describes the five tables with their keys, and the company in every key", async () => {
    const result = await callToolAs(demo, "describe_schema", {});
    const tables = result.structuredContent.tables as { table: string; primary_key: string[]; foreign_keys: { columns: string[]; references: string }[]; rows_in_your_company: number; description: string }[];
    expect(tables.map((t) => t.table)).toEqual([
      "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
    ]);
    const items = tables.find((t) => t.table === "public.order_items")!;
    expect(items.primary_key).toEqual(["org_id", "order_id", "product_id"]);
    expect(items.foreign_keys).toContainEqual(expect.objectContaining({ columns: ["org_id", "order_id"], references: "public.orders" }));
    expect(items.rows_in_your_company).toBe(608);
    expect(items.description).toMatch(/kept on purpose/);
    for (const t of tables) expect(t.primary_key[0]).toBe("org_id");
  });

  it("adds the flat sheet and the 1NF/2NF tables on request", async () => {
    const result = await callToolAs(demo, "describe_schema", { include_staging: true });
    const names = result.structuredContent.tables.map((t: { table: string }) => t.table);
    expect(names).toContain("staging.flat_sales");
    expect(names).toContain("staging.order_lines_1nf");
  });
});

describe("answer_business_question", () => {
  it.each(QUESTION_NAMES)("answers %s without an error", async (question) => {
    const result = await callToolAs(demo, "answer_business_question", { question, year: 2025 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.question).toBe(question);
  });

  it("monthly_revenue covers twelve months and adds up to the full year's revenue", async () => {
    const { structuredContent: answer } = await callToolAs(demo, "answer_business_question", { question: "monthly_revenue", year: 2025 });
    expect(answer.rows).toHaveLength(12);
    const total = answer.rows.reduce((sum: number, r: { revenue: number }) => sum + r.revenue, 0);
    expect(Math.round(total * 100) / 100).toBe(DEMO_REVENUE);
  });

  it("top_products honours the limit and ranks by revenue", async () => {
    const { structuredContent: answer } = await callToolAs(demo, "answer_business_question", { question: "top_products", limit: 3 });
    expect(answer.rows).toHaveLength(3);
    const revenues = answer.rows.map((r: { revenue: number }) => r.revenue);
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
  });

  it("price_changes shows cooking oil sold at 620 and 680", async () => {
    const { structuredContent: answer } = await callToolAs(demo, "answer_business_question", { question: "price_changes" });
    expect(answer.rows).toContainEqual({
      product: "Cooking Oil 1L", lowest_price_charged: 620, highest_price_charged: 680, list_price_today: 680,
    });
  });

  it("says plainly when there is no data for the year", async () => {
    const result = await callToolAs(demo, "answer_business_question", { question: "monthly_revenue", year: 2024 });
    expect(result.structuredContent.rows).toEqual([]);
    expect(text(result)).toMatch(/no data/);
  });
});

describe("compare_designs", () => {
  it("finds the customer with two cities and names the update anomaly", async () => {
    const result = await callToolAs(demo, "compare_designs", { question: "customer_cities" });
    expect(result.structuredContent.differences.join(" ")).toMatch(/Al-Noor Mart: the flat sheet says Islamabad, Rawalpindi/);
    expect(result.structuredContent.anomaly).toMatch(/^Update anomaly/);
  });

  it("shows the revenue the flat sheet can't add up, and why", async () => {
    const result = await callToolAs(demo, "compare_designs", { question: "total_revenue" });
    expect(result.structuredContent.normalized.rows[0].revenue).toBe(DEMO_REVENUE);
    expect(result.structuredContent.flat.rows[0].revenue).toBeLessThan(DEMO_REVENUE);
    expect(result.structuredContent.anomaly).toMatch(/3 row\(s\)/);
  });

  it.each(COMPARISON_NAMES)("runs %s and reports at least one difference", async (question) => {
    const result = await callToolAs(demo, "compare_designs", { question });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.differences.length).toBeGreaterThan(0);
  });
});

describe("TenantContext isolation: each company sees only its own sales", () => {
  it("gives two companies different answers from their own rows", async () => {
    const ask = async (who: TenantContext) =>
      (await callToolAs(who, "answer_business_question", { question: "average_order_value" })).structuredContent.rows[0];
    const mine = await ask(demo);
    const theirs = await ask(smaller);
    expect(mine.orders).toBe(304);
    expect(theirs.orders).toBe(204);
    expect(theirs.revenue).toBeLessThan(mine.revenue);
  });

  it("shows a company with no data nothing at all from the other companies", async () => {
    for (const question of QUESTION_NAMES) {
      const result = await callToolAs(empty, "answer_business_question", { question });
      const rows = result.structuredContent.rows as Record<string, unknown>[];
      // average_order_value always returns one summary row, of zeros.
      if (question === "average_order_value") expect(rows).toEqual([{ orders: 0, revenue: 0, average_order_value: 0 }]);
      else expect(rows).toEqual([]);
    }
    const schema = await callToolAs(empty, "describe_schema", { include_staging: true });
    for (const t of schema.structuredContent.tables) expect(t.rows_in_your_company).toBe(0);
    const compared = await callToolAs(empty, "compare_designs", { question: "customer_cities" });
    expect(text(compared)).toMatch(/no sales data/);
  });
});
