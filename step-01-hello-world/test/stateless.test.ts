import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries its own protocol version and client details,
// because there is no initialize handshake any more.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string): Request {
  const headers: Record<string, string> = {
    // A real client always sends Host; the handler rejects requests without one
    // (DNS-rebinding protection), so an in-process test request must set it too.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
}

type ToolResult = {
  id: number;
  result: { structuredContent?: Record<string, string>; isError?: boolean; tools?: { name: string }[] };
};

async function call(request: Request): Promise<ToolResult> {
  const response = await exports.default.fetch(request);
  expect(response.status).toBe(200);
  return (await response.json()) as ToolResult;
}

describe("learn-mcp-step-01", () => {
  it("lists the greet and get_time tools", async () => {
    const body = await call(mcpRequest(1, "tools/list", {}));
    expect(body.result.tools?.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps no state between 20 concurrent greet calls", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);
    const bodies = await Promise.all(
      names.map((name, i) => call(mcpRequest(i + 100, "tools/call", { name: "greet", arguments: { name } }, "greet"))),
    );
    bodies.forEach((body, i) => {
      expect(body.id).toBe(i + 100);
      expect(body.result.structuredContent?.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const body = await call(
      mcpRequest(200, "tools/call", { name: "get_time", arguments: { timezone: "Mars/Base" } }, "get_time"),
    );
    expect(body.result.isError).toBe(true);
  });

  it("returns local time for a valid time zone", async () => {
    const body = await call(
      mcpRequest(201, "tools/call", { name: "get_time", arguments: { timezone: "Asia/Karachi" } }, "get_time"),
    );
    expect(body.result.structuredContent?.timezone).toBe("Asia/Karachi");
  });
});
