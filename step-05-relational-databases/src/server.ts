import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AnswerSchema, answerAsText, answerQuestion, QUESTION_NAMES, QUESTIONS } from "./business-questions";
import { COMPARISON_NAMES, COMPARISONS, ComparisonResult, comparisonAsText, compareDesigns } from "./compare-designs";
import { DatabaseUnavailableError, withDb } from "./db";
import { listCompanyMembers, MemberSchema } from "./members";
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
  /** Runs read-only work against Neon and turns a database failure into a retryable tool error. */
  async function readSales<T>(work: Parameters<typeof withDb<T>>[1]): Promise<{ ok: true; value: T } | { ok: false; error: CallToolResult }> {
    try {
      return { ok: true, value: await withDb(databaseUrl, work) };
    } catch (error) {
      // Log the reason for us; tell the model only what it can act on.
      console.error(JSON.stringify({ event: "sales_query_failed", org: tenant.orgId, message: String(error) }));
      return {
        ok: false,
        error: toolError(
          error instanceof DatabaseUnavailableError
            ? "The sales database did not respond (it may be waking up). Nothing was changed. Try the same call again in a few seconds."
            : "The sales query failed. Nothing was changed. Try again; if it keeps failing, tell the user the sales data is unavailable.",
        ),
      };
    }
  }

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.5.0" },
    {
      instructions:
        "Stockroom sales assistant for one company: the signed-in user's own. Amounts are in Pakistani rupees (PKR). " +
        "Use answer_business_question for questions about sales (revenue, products, customers, categories, cities, prices). " +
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
