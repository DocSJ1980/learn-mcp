import { describe, expect, it } from "vitest";
import { sendAs, TENANT_A } from "./helpers";

/**
 * Step 16, SECURITY.md R10: every tool input is bounded. This walks the JSON
 * Schema each tool advertises in tools/list (the one the SDK validates
 * against) and lists every place that would accept unbounded input.
 */

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: boolean | Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
};

export function unbounded(schema: Schema, path: string, found: string[] = []): string[] {
  for (const sub of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) unbounded(sub, path, found);
  if (schema.enum || schema.const !== undefined) return found;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  for (const type of types) {
    if (type === "string" && schema.maxLength === undefined) found.push(`${path}: string without maxLength`);
    if ((type === "number" || type === "integer") && (schema.minimum ?? schema.exclusiveMinimum) === undefined) found.push(`${path}: number without minimum`);
    if ((type === "number" || type === "integer") && (schema.maximum ?? schema.exclusiveMaximum) === undefined) found.push(`${path}: number without maximum`);
    if (type === "array" && schema.maxItems === undefined) found.push(`${path}: array without maxItems`);
    if (type === "object" && schema.additionalProperties !== false) found.push(`${path}: object that accepts extra keys`);
  }
  for (const [key, sub] of Object.entries(schema.properties ?? {})) unbounded(sub, `${path}.${key}`, found);
  if (schema.items) unbounded(schema.items, `${path}[]`, found);
  return found;
}

describe("every tool input is bounded (R10)", () => {
  it("has a length on every string, a range on every number, a size on every array, and no extra keys", async () => {
    const { result } = await sendAs(TENANT_A, "tools/list", {});
    const tools = result!.tools as { name: string; inputSchema: Schema }[];
    expect(tools.length).toBeGreaterThan(28);
    const found = tools.flatMap((tool) => unbounded(tool.inputSchema, tool.name));
    expect(found).toEqual([]);
  });

  it("catches what it should (the walker itself)", () => {
    expect(unbounded({ type: "object", properties: { a: { type: "string" }, n: { type: "integer", minimum: 1 }, l: { type: "array", items: { type: "string", maxLength: 3 } } } }, "t")).toEqual([
      "t: object that accepts extra keys",
      "t.a: string without maxLength",
      "t.n: number without maximum",
      "t.l: array without maxItems",
    ]);
  });
});
