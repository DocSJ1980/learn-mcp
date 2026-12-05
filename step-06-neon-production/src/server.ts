import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AnswerSchema, answerAsText, answerQuestion, QUESTION_NAMES, QUESTIONS } from "./business-questions";
import { COMPARISON_NAMES, COMPARISONS, ComparisonResult, comparisonAsText, compareDesigns } from "./compare-designs";
import { CreatedOrder, CreateOrderInput, checkOrderInput, createOrder, createdOrderAsText, OrderInputError } from "./create-order";
import { DatabaseUnavailableError, forTenant, type Db } from "./db";
import { listCompanyMembers, MemberSchema } from "./members";
import { BadCursorError, ListOrdersInput, listOrders, OrdersPage, ordersAsText } from "./orders";
import { SalesSummary, SalesSummaryInput, salesSummary, summaryAsText } from "./sales-summary";
import { SchemaDescription, describeSchema, schemaAsText } from "./schema-description";
import type { Tenant } from "./tenant";

/**
 * Stockroom's sales assistant server.
 *
 * Step 5 moves the business data from Workers KV to Neon Postgres, so the
 * KV notes tools, their note:// resources and the summarize_notes prompt from
 * steps 2 to 4 are gone. Three read-only tools sit on the normalized sales
 * schema. They run only SQL written in this project, with parameters, and
 * always for the caller's own company: no tool accepts SQL, a table name or a
 * company id. Tool names, descriptions and schemas are written for the model,
 * which never sees this code.
 */

/** The only fields a failed database call may log: no rows, no SQL, no messages, no connection strings. */
export function logFields(event: string, orgId: string, error: unknown) {
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : null;
  const kind = error instanceof Error ? error.name : typeof error;
  return { event, org: orgId, kind, code };
}

/** A tool error the model can read and act on, instead of an exception. */
export function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export type ServerDeps = {
  /** The auth database (D1), read here only for the company's member list. */
  db: D1Database;
  /** The business database (Neon), opened per request through src/db.ts. */
  databaseUrl: string;
  /** Who is calling, for which company, with which role (see tenant.ts). */
  tenant: Tenant;
};

/**
 * Builds a fresh MCP server for one request, bound to one caller.
 *
 * The tenant is fixed when the server is built, before any tool runs. Tools
 * never take a company or user ID as an argument. Called once per request by
 * the handler in mcp.ts, after the access token and membership are checked.
 */
export function buildServer({ db, databaseUrl, tenant }: ServerDeps): McpServer {
  /**
   * Runs work against Neon in one transaction and turns a failure into a tool
   * error the model can act on. Reads use a READ ONLY transaction; create_order
   * asks for a read-write one.
   */
  async function runSales<T>(
    work: (db: Db) => Promise<T>,
    { write = false }: { write?: boolean } = {},
  ): Promise<{ ok: true; value: T } | { ok: false; error: CallToolResult }> {
    try {
      // Every tool's queries run here, in one transaction for the caller's company.
      return { ok: true, value: await forTenant({ databaseUrl, orgId: tenant.orgId }, work, { readOnly: !write }) };
    } catch (error) {
      // Mistakes the caller can fix; their messages say how. The transaction was rolled back.
      if (error instanceof BadCursorError || error instanceof OrderInputError) return { ok: false, error: toolError(error.message) };
      // Log what we need to investigate, never the data: the company, whether it
      // was a write, and the error's kind and SQLSTATE code. Not the message, which
      // can quote a value (lesson 19.10, gap 6), and never SQL or connection strings.
      console.error(JSON.stringify(logFields(write ? "sales_write_failed" : "sales_query_failed", tenant.orgId, error)));
      if (error instanceof DatabaseUnavailableError) {
        return {
          ok: false,
          error: toolError("The sales database did not respond (it may be waking up). Nothing was changed. Try the same call again in a few seconds."),
        };
      }
      return {
        ok: false,
        error: toolError(
          write
            ? "The order could not be saved, and no part of it was kept. Before trying again, check with list_orders (filter by the customer) that it isn't already there, so it isn't recorded twice."
            : "The sales query failed. Nothing was changed. Try again; if it keeps failing, tell the user the sales data is unavailable.",
        ),
      };
    }
  }
  const readSales = <T,>(work: (db: Db) => Promise<T>) => runSales(work);

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "0.6.0" },
    {
      instructions:
        "Stockroom sales assistant for one company: the signed-in user's own. Amounts are in Pakistani rupees (PKR). " +
        "Use answer_business_question for questions about sales (revenue, products, customers, categories, cities, prices). " +
        "Use get_sales_summary for totals over a date range by month, product or customer, and list_orders to page through individual orders. " +
        "Use create_order only when the user asks to record a sale. " +
        "Use describe_schema when the user asks how the data is organized or what a table means. " +
        "Use compare_designs when the user asks why the old spreadsheet was a problem or why normalization matters. " +
        "Company admins can call list_company_members to see who is in their company.",
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List the people in the user's own company with their role (admin or member) and when they joined. " +
        "Only company admins may call this. Use it when an admin asks who is in their company or who has which role. " +
        "It always lists the company the user connected with; it can't look at any other company.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(MemberSchema), total: z.number().int(), truncated: z.boolean() }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // Role check on the server, with the role read from D1 on this request.
      if (tenant.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list the company's members, and you are a member. " +
            "Ask an admin of your company if you need the member list.",
        );
      }
      let page;
      try {
        page = await listCompanyMembers(db, tenant.orgId);
      } catch {
        return toolError("The member list could not be read. Nothing was changed. Try the same call again in a few seconds.");
      }
      const lines = page.members.map((m) => `- ${m.name} <${m.email}> · ${m.role} · joined ${m.joined_at.slice(0, 10)}`);
      const more = page.truncated ? `Showing the first ${page.members.length} of ${page.total}.` : "";
      return {
        content: [{ type: "text", text: [`${page.total} member${page.total === 1 ? "" : "s"} in your company:`, ...lines, more].filter(Boolean).join("\n") }],
        structuredContent: page,
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the company's sales data is organized: each table, what it holds, its columns and types, its " +
        "primary key, its foreign keys (which table each one points to) and its unique constraints, with how many rows " +
        "the user's company has in each. Use it when the user asks what data exists, what a table or column means, or " +
        "how tables relate, or before explaining the design. Set include_staging to true to also describe the original " +
        "flat spreadsheet and the 1NF and 2NF steps of its normalization. It does not answer sales questions: use " +
        "answer_business_question for those.",
      inputSchema: z.object({
        include_staging: z
          .boolean()
          .default(false)
          .describe("true to include the flat spreadsheet (staging.flat_sales) and the 1NF/2NF tables; false for only the five tables in use."),
      }),
      outputSchema: SchemaDescription,
      annotations: readOnly,
    },
    async ({ include_staging }) => {
      const result = await readSales((sql) => describeSchema(sql, tenant.orgId, include_staging));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: schemaAsText(result.value) }], structuredContent: result.value };
    },
  );

  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].description})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed questions about the company's sales, computed from its orders. Pick the question that " +
        `matches what the user asked: ${questionList}. ` +
        "If the user's question isn't one of these, say so and offer the closest one; never guess numbers. " +
        "Amounts are PKR. Results are for the user's own company only.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer. Choose from the list in the tool description."),
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("Limit the answer to one calendar year, e.g. 2025. Leave it out for all years."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe("How many rows to return for ranked questions (top_products, top_customers, repeat_customers, slow_movers, inactive_customers). Default 5."),
      }),
      outputSchema: AnswerSchema,
      annotations: readOnly,
    },
    async ({ question, year, limit }) => {
      const result = await readSales((sql) => answerQuestion(sql, tenant.orgId, question, { year: year ?? null, limit }));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: answerAsText(result.value) }], structuredContent: result.value };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the company's individual orders, newest first, one page at a time: order id, date, customer, number of " +
        "items and units, and order total in PKR. Filter by a date range, a customer_id or a product_id (orders that " +
        "include that product). Get customer and product ids from get_sales_summary. Each page returns total_matching " +
        "and, if there are more, next_cursor: pass it back as cursor with the same filters to get the next page. Don't " +
        "page through everything to add up totals: use get_sales_summary or answer_business_question for totals.",
      inputSchema: ListOrdersInput,
      outputSchema: OrdersPage,
      annotations: readOnly,
    },
    async (args) => {
      if (args.from && args.to && args.from > args.to) {
        return toolError(`The date range is backwards: from ${args.from} is after to ${args.to}. Swap them and try again.`);
      }
      const result = await readSales((sql) => listOrders(sql, tenant.orgId, args));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: ordersAsText(result.value) }], structuredContent: result.value };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales by month, product or customer",
      description:
        "Total orders, units and revenue (PKR) for a date range, grouped by month, product or customer, with the grand " +
        "total for the range. Shows the top rows (latest months, or best-selling products or customers by revenue) and " +
        "adds up the rest in 'others', so totals are always complete. Product and customer rows carry an id to use as " +
        "a list_orders filter. Use it for questions like 'sales by month this year' or 'top customers since March'.",
      inputSchema: SalesSummaryInput,
      outputSchema: SalesSummary,
      annotations: readOnly,
    },
    async (args) => {
      if (args.from && args.to && args.from > args.to) {
        return toolError(`The date range is backwards: from ${args.from} is after to ${args.to}. Swap them and try again.`);
      }
      const result = await readSales((sql) => salesSummary(sql, tenant.orgId, args));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: summaryAsText(result.value) }], structuredContent: result.value };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Record a new order",
      description:
        "Record a sale: one new order for one of the company's customers, with 1 to 20 products and their quantities. " +
        "Use it only when the user asks to record, place or create an order, never to answer a question. The server " +
        "assigns the order id (the next SO-number) and copies each product's current catalog price onto the order, so " +
        "don't send ids or prices beyond customer_id and product_id. Get those ids from get_sales_summary (group_by " +
        "customer or product). Each call creates a new order, so don't repeat a call that succeeded. If it fails, " +
        "nothing is saved, and the error says what to fix.",
      inputSchema: CreateOrderInput,
      outputSchema: CreatedOrder,
      // Writes (not read-only), but only adds a row: nothing is overwritten or
      // deleted (not destructive). Calling twice records two orders (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      let orderDate: string;
      try {
        orderDate = checkOrderInput(args);
      } catch (error) {
        if (error instanceof OrderInputError) return toolError(error.message);
        throw error;
      }
      const result = await runSales((sql) => createOrder(sql, tenant.orgId, args, orderDate), { write: true });
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: createdOrderAsText(result.value) }], structuredContent: result.value };
    },
  );

  const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].description})`).join("; ");
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Run one question against the company's original flat spreadsheet (one row per order line, customer and " +
        "product details repeated, some cells listing several products) and against the normalized tables, then report " +
        "where the answers differ and which anomaly causes it. Use it when the user asks why the old spreadsheet gave " +
        "wrong or inconsistent answers (for example a customer with two cities), or why normalization matters. " +
        `Questions: ${comparisonList}. For ordinary sales questions use answer_business_question instead.`,
      inputSchema: z.object({
        question: z.enum(COMPARISON_NAMES).describe("Which comparison to run. Choose from the list in the tool description."),
      }),
      outputSchema: ComparisonResult,
      annotations: readOnly,
    },
    async ({ question }) => {
      const result = await readSales((sql) => compareDesigns(sql, tenant.orgId, question));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: comparisonAsText(result.value) }], structuredContent: result.value };
    },
  );

  return server;
}
