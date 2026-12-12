/**
 * Step 17 evals: does the model pick the right tool, with the right arguments,
 * for what a sales manager or a member of staff actually types?
 *
 *   pnpm evals                 # both parts against EVAL_SERVER_URL
 *   pnpm evals -- --choice     # part 1 only
 *   pnpm evals -- --live       # part 2 only
 *
 * Part 1, choice only: reads the tool definitions from the staging server's
 * tools/list, sends each of the 30 prompts in evals/prompts.json to the model
 * (deepseek-v4.1-flash on Ollama Cloud by default) with those definitions, and
 * scores the FIRST tool the model chooses and its arguments. Nothing runs. The widget is scored from the chosen tool's
 * _meta.ui.resourceUri, the screen an MCP Apps host would open.
 *
 * Part 2, live: the read-only prompts (live: true) again, but now the script
 * acts as the MCP client: each tool the model calls really runs on the staging
 * server and its result goes back to the model, until it answers (at most four
 * rounds). Only read-only tools are offered (readOnlyHint in tools/list), so no
 * prompt can change data. No widgets show here: the manual pass in Claude and
 * ChatGPT checks those.
 *
 * Why not Claude: the Claude API's MCP connector would do part 2 for us, but it
 * needs a paid key. A cheap open model on Ollama Cloud is a harder test of the
 * tool descriptions anyway: if a small model picks the right tool, Claude will.
 *
 * Needs: OLLAMA_CLOUD_API_KEY in .env, EVAL_EMAIL and EVAL_PASSWORD in
 * .dev.vars (a throwaway account only the evals use), and optionally
 * EVAL_SERVER_URL and EVAL_MODEL. Token counts are printed at the end.
 * Results go to evals/results/ and the latest table to evals/RESULTS.md.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { evalToken } from "./eval-auth.ts";

type Expected = { id: number; who: string; prompt: string; tool: string | string[]; args: Record<string, unknown>; widget: string | null; live?: boolean };
type McpTool = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } };
type Row = { id: number; prompt: string; expected: string; chosen: string; toolOk: boolean; argsOk: boolean; widgetOk: boolean; note: string };

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.join(here, "..");
const SERVER = process.env.EVAL_SERVER_URL ?? "https://learn-mcp-step-17.reddotsesports.workers.dev/mcp";
const MODEL = process.env.EVAL_MODEL ?? "deepseek-v4.1-flash";
const OLLAMA = process.env.OLLAMA_URL ?? "https://ollama.com/api/chat";
const only = process.argv.includes("--choice") ? "choice" : process.argv.includes("--live") ? "live" : "both";

for (const name of ["OLLAMA_CLOUD_API_KEY", "EVAL_EMAIL", "EVAL_PASSWORD"]) {
  if (!process.env[name]) throw new Error(`${name} is missing: add it to .env or .dev.vars (see .dev.vars.example).`);
}

// ---- A small MCP client: one JSON-RPC POST per call, as the 2026-07-28 spec has it.
let nextId = 1;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}, name?: string) {
  const response = await fetch(SERVER, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
        },
      },
    }),
  });
  const body = (await response.json()) as { result?: Record<string, any>; error?: { message: string } };
  if (!response.ok || body.error) throw new Error(`${method} failed: HTTP ${response.status} ${body.error?.message ?? ""}`);
  return body.result!;
}

/** tools/call, answering a confirmation the way a user in a client without forms would. */
async function callTool(token: string, tool: string, args: Record<string, unknown> = {}) {
  const first = await rpc(token, "tools/call", { name: tool, arguments: args }, tool);
  const asked = first._meta?.["stockroom/confirmation"] as { word: string; confirmation_token: string } | undefined;
  if (!asked) return first;
  return rpc(token, "tools/call", { name: tool, arguments: { ...args, confirmation_token: asked.confirmation_token, confirm: asked.word } }, tool);
}

// ---- Scoring
const same = (want: unknown, got: unknown) =>
  want === "*" ? got !== undefined && got !== null && got !== "" : String(want).toLowerCase() === String(got ?? "").toLowerCase();
const widgetOf = (tool: McpTool | undefined) => tool?._meta?.ui?.resourceUri?.replace(/^ui:\/\/stockroom\//, "").replace(/\.html$/, "") ?? null;

function score(expected: Expected, chosen: string | undefined, input: Record<string, unknown>, tools: Map<string, McpTool>): Row {
  const allowed = Array.isArray(expected.tool) ? expected.tool : [expected.tool];
  const toolOk = chosen !== undefined && allowed.includes(chosen);
  const wrongArgs = Object.entries(expected.args).filter(([key, want]) => !same(want, input[key]));
  const argsOk = toolOk && wrongArgs.length === 0;
  // "*": the prompt allows tools with and without a screen, so the widget is not scored.
  const widgetOk = toolOk && (expected.widget === "*" || widgetOf(tools.get(chosen!)) === expected.widget);
  const note = !chosen ? "no tool called" : !toolOk ? "wrong tool" : wrongArgs.length ? `args: ${wrongArgs.map(([k]) => `${k}=${JSON.stringify(input[k])}`).join(", ")}` : "";
  return { id: expected.id, prompt: expected.prompt.split("\n")[0]!, expected: allowed.join(" or "), chosen: chosen ?? "-", toolOk, argsOk, widgetOk, note };
}

// ---- Runs, through Ollama's chat API (one plain fetch, no SDK)
type ToolCall = { function: { name: string; arguments: Record<string, unknown> } };
type Message = { role: "system" | "user" | "assistant" | "tool"; content: string; tool_calls?: ToolCall[]; tool_name?: string };
type FunctionTool = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
const usage = { input: 0, output: 0 };

async function chat(messages: Message[], definitions: FunctionTool[]): Promise<Message> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(OLLAMA, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.OLLAMA_CLOUD_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, stream: false, messages, tools: definitions, options: { temperature: 0 } }),
    });
    // A busy or rate-limited cloud model is retried a few times, not scored as a failure.
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    if (!response.ok) throw new Error(`model call failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    const body = (await response.json()) as { message: Message; prompt_eval_count?: number; eval_count?: number };
    usage.input += body.prompt_eval_count ?? 0;
    usage.output += body.eval_count ?? 0;
    return body.message;
  }
}

// The server's own definitions, exactly as tools/list gave them.
const asFunctions = (list: McpTool[]): FunctionTool[] =>
  list.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema } }));

async function choiceOnly(prompts: Expected[], tools: Map<string, McpTool>, instructions: string): Promise<Row[]> {
  const definitions = asFunctions([...tools.values()]);
  const rows: Row[] = [];
  for (const expected of prompts) {
    const reply = await chat([{ role: "system", content: instructions }, { role: "user", content: expected.prompt }], definitions);
    // Only the first call counts: that is the tool the description led the model to.
    const call = reply.tool_calls?.[0]?.function;
    const row = score(expected, call?.name, call?.arguments ?? {}, tools);
    rows.push(row);
    console.log(`  ${row.toolOk && row.argsOk && row.widgetOk ? "pass" : "FAIL"}  #${row.id} ${row.chosen} ${row.note}`);
  }
  return rows;
}

async function live(prompts: Expected[], tools: Map<string, McpTool>, instructions: string, token: string): Promise<Row[]> {
  // Read-only tools only, so no prompt can change data.
  const definitions = asFunctions([...tools.values()].filter((t) => t.annotations?.readOnlyHint === true));
  const rows: Row[] = [];
  for (const expected of prompts) {
    const messages: Message[] = [{ role: "system", content: instructions }, { role: "user", content: expected.prompt }];
    let first: ToolCall["function"] | undefined;
    let error = "";
    for (let round = 0; round < 4; round++) {
      const reply = await chat(messages, definitions);
      messages.push(reply);
      if (!reply.tool_calls?.length) break; // the model answered in words
      for (const { function: call } of reply.tool_calls) {
        const isFirst = first === undefined;
        first ??= call;
        const result = await rpc(token, "tools/call", { name: call.name, arguments: call.arguments }, call.name).catch(
          (e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }) as Record<string, any>,
        );
        if (result.isError && isFirst) error = JSON.stringify(result.content).slice(0, 120);
        messages.push({ role: "tool", tool_name: call.name, content: JSON.stringify(result.structuredContent ?? result.content).slice(0, 8000) });
      }
    }
    const row = score(expected, first?.name, first?.arguments ?? {}, tools);
    if (error) {
      row.argsOk = false;
      row.note = `tool error: ${error}`;
    }
    rows.push(row);
    console.log(`  ${row.toolOk && row.argsOk ? "pass" : "FAIL"}  #${row.id} ${row.chosen} ${row.note}`);
  }
  return rows;
}

function table(title: string, rows: Row[], withWidget: boolean): string {
  const passed = rows.filter((r) => r.toolOk && r.argsOk && (!withWidget || r.widgetOk)).length;
  const yes = (b: boolean) => (b ? "✅" : "❌");
  return [
    `### ${title}: ${passed} of ${rows.length} passed`,
    "",
    `| # | Prompt | Expected | Chosen | Tool | Args | ${withWidget ? "Widget | " : ""}Note |`,
    `| --- | --- | --- | --- | --- | --- | ${withWidget ? "--- | " : ""}--- |`,
    ...rows.map((r) => `| ${r.id} | ${r.prompt.replaceAll("|", "\\|")} | ${r.expected} | ${r.chosen} | ${yes(r.toolOk)} | ${yes(r.argsOk)} | ${withWidget ? `${yes(r.widgetOk)} | ` : ""}${r.note} |`),
    "",
  ].join("\n");
}

const { prompts } = JSON.parse(await readFile(path.join(root, "evals/prompts.json"), "utf8")) as { prompts: Expected[] };
console.log(`Signing in to ${SERVER} as the eval account…`);
const token = await evalToken(SERVER, process.env.EVAL_EMAIL!, process.env.EVAL_PASSWORD!);
const listed = (await rpc(token, "tools/list")).tools as McpTool[];
const tools = new Map(listed.map((t) => [t.name, t]));
const instructions = ((await rpc(token, "server/discover").catch(() => ({}))) as { instructions?: string }).instructions ?? "";
console.log(`${tools.size} tools; server instructions ${instructions ? "found" : "not found"}.`);

// The eval company needs data for the live run: load the demo sample once.
const probe = await callTool(token, "answer_business_question", { question: "average_order_value" });
if (JSON.stringify(probe).includes("NO_DATA") && tools.has("load_sample_data")) {
  console.log("The eval company is empty: loading sample data.");
  await callTool(token, "load_sample_data");
}

const stamp = new Date().toISOString().slice(0, 16).replace(":", "");
const fileModel = MODEL.replaceAll(":", "_");
const sections: string[] = [`# Eval results`, "", `Server \`${SERVER}\`, model \`${MODEL}\`, run ${new Date().toISOString()}.`, ""];
if (only !== "live") {
  console.log("Part 1: choice only (nothing runs)");
  sections.push(table("Part 1, choice only (30 prompts)", await choiceOnly(prompts, tools, instructions), true));
}
if (only !== "choice") {
  console.log("Part 2: live, tools really run (read-only tools only)");
  sections.push(table(`Part 2, live: tools really run on the server (${prompts.filter((p) => p.live).length} read-only prompts)`, await live(prompts.filter((p) => p.live), tools, instructions, token), false));
}

sections.push(`Tokens: ${usage.input} input, ${usage.output} output (Ollama Cloud plan usage, no per-token bill).`, "");

await mkdir(path.join(root, "evals/results"), { recursive: true });
const report = sections.join("\n");
await writeFile(path.join(root, `evals/results/${stamp}-${fileModel}.md`), report);
// Only a full run replaces the headline results; a --choice or --live run stays in evals/results/.
if (only === "both") await writeFile(path.join(root, "evals/RESULTS.md"), report);
console.log(`\nWrote ${only === "both" ? "evals/RESULTS.md and " : ""}evals/results/${stamp}-${fileModel}.md. ${usage.input} input and ${usage.output} output tokens.`);
