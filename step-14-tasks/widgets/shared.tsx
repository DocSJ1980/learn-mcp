// What every Stockroom widget shares: connecting to the host, following its
// theme, reading a tool result, calling a tool back, and formatting.
//
// Only the standard MCP Apps API (@modelcontextprotocol/ext-apps) is used, never
// window.openai or anything Claude-only, so the same page runs in Claude and
// ChatGPT (book lesson 20.9).
import { type App, applyDocumentTheme, type McpUiHostContext, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { type ReactNode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

/** The parts of a tool result a widget reads. */
export type ToolResult = {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
};

/** The first text block of a result: the summary the model reads, and the error message when isError is set. */
export function resultText(result: ToolResult): string {
  return result.content?.find((block) => block.type === "text")?.text ?? "";
}

type Connection<T> = {
  app: App | null;
  /** The latest structured result for this widget: from the tool call that opened it, or a call-back. */
  data: T | null;
  /** A tool error, or a failure to reach the host, as text to show. */
  error: string | null;
  /** True until the first result arrives. */
  waiting: boolean;
  /** Replace what the widget shows, after a call-back returns. */
  setData: (data: T) => void;
  setError: (message: string | null) => void;
};

/**
 * Connects to the host and keeps the widget's state.
 *
 * The handlers are attached in onAppCreated, before connect(), so the first
 * tool result is never missed. The host theme (light or dark) and its style
 * variables (colours, fonts, radii) are applied to the page, so the widget
 * looks native in each host; styles.css has fallbacks for hosts that send none.
 */
export function useStockroomApp<T>(name: string, parse: (structured: unknown) => T | null): Connection<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>();

  const { app, error: connectError } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "0.9.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolresult = (result: ToolResult) => {
        if (result.isError) return setError(resultText(result) || "The tool failed.");
        const parsed = parse(result.structuredContent);
        if (parsed) {
          setError(null);
          setData(parsed);
        } else {
          setError("The result had no data this screen can show. The text answer above has it.");
        }
      };
      created.onhostcontextchanged = (context) => setHostContext((previous) => ({ ...previous, ...context }));
    },
  });

  useEffect(() => {
    if (app) setHostContext(app.getHostContext());
  }, [app]);
  useEffect(() => {
    applyDocumentTheme(hostContext?.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  }, [hostContext?.theme]);
  useHostStyles(app, app?.getHostContext());

  return {
    app,
    data,
    error: error ?? (connectError ? `Could not connect to the chat app: ${connectError.message}` : null),
    waiting: data === null && error === null && !connectError,
    setData,
    setError,
  };
}

/**
 * Calls one of this server's tools from the widget, through the host. The call
 * goes to /mcp with the signed-in user's token like any other, so the server
 * checks the company again and row-level security applies: the widget never
 * sends a company or user id, and can't reach another company's data.
 */
export async function callTool<T>(
  app: App,
  name: string,
  args: Record<string, unknown>,
  parse: (structured: unknown) => T | null,
): Promise<{ ok: true; data: T; text: string } | { ok: false; message: string }> {
  try {
    const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
    if (result.isError) return { ok: false, message: resultText(result) || `${name} failed.` };
    const data = parse(result.structuredContent);
    if (!data) return { ok: false, message: `${name} returned no data this screen can show.` };
    return { ok: true, data, text: resultText(result) };
  } catch (error) {
    return { ok: false, message: `The chat app could not reach the server (${error instanceof Error ? error.message : "unknown error"}). Try again.` };
  }
}

const pkr = new Intl.NumberFormat("en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 });
/** Amounts are Pakistani rupees, whole numbers. */
export const money = (amount: number) => pkr.format(amount);
export const count = (n: number) => n.toLocaleString("en-PK");

/** The frame every widget uses: a title, an optional line under it, and the body. */
export function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <main className="card">
      <header>
        <h1>{title}</h1>
        {subtitle ? <p className="muted">{subtitle}</p> : null}
      </header>
      {children}
    </main>
  );
}

export function Status({ waiting, error }: { waiting: boolean; error: string | null }) {
  if (error) return <p className="error" role="alert">{error}</p>;
  if (waiting) return <p className="muted" aria-live="polite">Loading…</p>;
  return null;
}

/** Mounts a widget into the page's #root. */
export function mount(node: ReactNode) {
  createRoot(document.getElementById("root")!).render(node);
}
