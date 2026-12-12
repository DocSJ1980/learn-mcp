import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/db";
import { errorCodeOf, errorTypeOf } from "../src/observability";
import { callToolAs, callToolOnceAs } from "./helpers";
import { makeTwoTenants, type TwoTenants } from "./tenancy/two-tenants";

/**
 * Step 17: every tool call leaves exactly one structured log line (tool, ids,
 * duration, outcome, error type), and no line ever carries an argument, an
 * email or a name. Workers Logs indexes these fields; OBSERVABILITY.md shows
 * the queries.
 */

let owner: Client;
let retailer: Client;
let t: TwoTenants;
let lines: Record<string, unknown>[];
let raw: string[];

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  retailer = createClient(env.TEST_RETAILER_OWNER_DATABASE_URL);
  await Promise.all([owner.connect(), retailer.connect()]);
  t = await makeTwoTenants(owner, retailer);
});
afterAll(() => Promise.all([owner.end(), retailer.end()]));

function capture() {
  lines = [];
  raw = [];
  const keep = (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    raw.push(text);
    try {
      lines.push(JSON.parse(text) as Record<string, unknown>);
    } catch {
      // not a structured line
    }
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
}
afterEach(() => vi.restoreAllMocks());

const toolLines = () => lines.filter((l) => l.event === "tool_call");

describe("one structured line per tool call", () => {
  it("logs tool, company, user, request, duration and outcome for a successful call", async () => {
    capture();
    await callToolAs(t.a.asAdmin, "list_orders", { limit: 5 });
    const [line, ...more] = toolLines();
    expect(more).toHaveLength(0);
    expect(line).toMatchObject({ tool: "list_orders", org: t.a.orgId, user: t.a.admin.userId, request: t.a.asAdmin.requestId, outcome: "ok", error_type: null });
    expect(typeof line!.duration_ms).toBe("number");
    expect(Object.keys(line!).sort()).toEqual(["duration_ms", "error_type", "event", "org", "outcome", "request", "tool", "trace", "user"]);
  });

  it("records a refused call as an error, with a type and no message", async () => {
    capture();
    await callToolAs(t.a.asMember, "update_company_settings", { large_order_threshold: 5 });
    const line = toolLines().at(-1)!;
    expect(line.tool).toBe("update_company_settings");
    expect(line.outcome).not.toBe("ok");
    expect(typeof line.error_type).toBe("string");
  });

  it("logs the confirmation question of a destructive tool as confirm_asked", async () => {
    capture();
    await callToolOnceAs(t.a.asAdmin, "remove_member", { email: t.a.member.email });
    expect(toolLines().at(-1)).toMatchObject({ tool: "remove_member", outcome: "confirm_asked" });
  });

  it("never logs a tool's arguments, an email or a name", async () => {
    capture();
    const secret = "ZZ-OBSERVABILITY-SECRET-QUESTION about platinum rebates";
    await callToolAs(t.a.asAdmin, "search_sales_policy", { question: secret });
    await callToolAs(t.a.asAdmin, "invite_member", { email: "never-logged@example.test" });
    const everything = raw.join("\n");
    for (const forbidden of [secret, "never-logged@example.test", t.a.admin.email, "Shared Traders", "postgres://", "postgresql://", "Bearer "]) {
      expect(everything, `a log line contains ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe("error types", () => {
  it("keeps a safe code, otherwise the class name, never the message", () => {
    expect(errorTypeOf(Object.assign(new Error("customer Ali's phone 0300…"), { code: "23505" }))).toBe("23505");
    expect(errorTypeOf(new TypeError("Ali's order"))).toBe("TypeError");
    // A tool's error answer logs only its leading code, never the rest of the text.
    expect(errorCodeOf({ isError: true, content: [{ type: "text", text: "NO_DATA: Ali's company has no orders" }] })).toBe("NO_DATA");
    expect(errorCodeOf({ isError: true, content: [{ type: "text", text: "Ali's order was not found" }] })).toBeNull();
    expect(errorCodeOf({ content: [{ type: "text", text: "NO_DATA: fine" }] })).toBeNull();
    expect(errorTypeOf(Object.assign(new Error("x"), { code: "has spaces and data" }))).toBe("Error");
  });
});
