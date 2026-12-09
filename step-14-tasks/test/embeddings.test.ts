import { describe, expect, it } from "vitest";
import {
  checkVectors, EMBEDDING_DIMENSIONS, EmbeddingError, embedderFor, lexiconTokens, restEmbedder, TEST_MODEL, testEmbedder,
  toVectorLiteral, WORKERS_AI_MODEL,
} from "../src/embeddings";
import { POLICY_LIMITS, PolicyFormatError, splitPolicy } from "../src/policies";
import { POLICY_FILES } from "./policy-fixtures";

const ones = (n: number) => Array.from({ length: n }, () => 1);
const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));

describe("checkVectors: every vector has exactly 1,024 numbers", () => {
  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([ones(1024), ones(1024)], 2)).toHaveLength(2);
  });
  it("fails loudly on a model with other dimensions", () => {
    expect(() => checkVectors([ones(768)], 1)).toThrow(/768 numbers; this server needs exactly 1024/);
  });
  it("fails loudly on a missing vector or a non-number", () => {
    expect(() => checkVectors([ones(1024)], 2)).toThrow(EmbeddingError);
    expect(() => checkVectors([[...ones(1023), Number.NaN]], 1)).toThrow(/finite numbers/);
    expect(() => checkVectors(undefined, 1)).toThrow(EmbeddingError);
  });
  it("writes pgvector's text form", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  const embedder = testEmbedder();
  it("is deterministic, 1,024 numbers, length 1", async () => {
    const [a, b] = await embedder.embed(["Discounts up to 15%", "Discounts up to 15%"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 10);
    expect(embedder.model).toBe(TEST_MODEL);
  });
  it("maps synonyms, so a question in the user's words finds the rule's words", async () => {
    expect(lexiconTokens("Do we need a PO?")).toContain("purchase_order");
    const [q, rule, other] = await embedder.embed([
      "Can I give a price cut to a new customer?",
      "A new customer's first order may get at most 10% off.",
      "Customers pay within 30 days of the invoice date.",
    ]);
    expect(cosine(q!, rule!)).toBeGreaterThan(cosine(q!, other!));
  });
  it("refuses an empty text", async () => {
    await expect(embedder.embed(["  "])).rejects.toThrow(EmbeddingError);
  });
});

describe("the Workers AI embedders", () => {
  it("call bge-m3 through the REST API with the token, and check the answer", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const text = JSON.parse(init.body as string).text as string[];
      return Response.json({ success: true, result: { shape: [text.length, 1024], data: text.map(() => ones(1024)) } });
    }) as unknown as typeof fetch;
    const embedder = restEmbedder("0123456789abcdef0123456789abcdef", "tok", fakeFetch);
    expect(await embedder.embed(["a", "b"])).toHaveLength(2);
    expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/${WORKERS_AI_MODEL}`);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });
  it("fail loudly when the model returns another size, or refuses", async () => {
    const wrongSize = (async () => Response.json({ success: true, result: { data: [ones(768)] } })) as unknown as typeof fetch;
    await expect(restEmbedder("0123456789abcdef0123456789abcdef", "tok", wrongSize).embed(["a"])).rejects.toThrow(/768/);
    const refused = (async () => Response.json({ success: false, errors: [{ message: "Authentication error" }] }, { status: 403 })) as unknown as typeof fetch;
    await expect(restEmbedder("0123456789abcdef0123456789abcdef", "tok", refused).embed(["a"])).rejects.toThrow(/HTTP 403\): Authentication error/);
    expect(() => restEmbedder("0123456789abcdef0123456789abcdef", "")).toThrow(/WORKERS_AI_API_TOKEN/);
  });
  it("the Worker's embedder is the test one only when EMBEDDINGS is 'test', else the AI binding", async () => {
    expect(embedderFor({ EMBEDDINGS: "test" }).model).toBe(TEST_MODEL);
    const ai = { run: async () => ({ shape: [1, 1024], data: [ones(1024)] }) } as unknown as Ai;
    const real = embedderFor({ EMBEDDINGS: "workers-ai", AI: ai });
    expect(real.model).toBe(WORKERS_AI_MODEL);
    expect(await real.embed(["a"])).toHaveLength(1);
    expect(() => embedderFor({ EMBEDDINGS: "workers-ai" })).toThrow(/AI binding/);
  });
});

describe("splitPolicy: one passage per numbered rule", () => {
  it("splits every sample policy, numbering rules from 1", () => {
    for (const set of Object.values(POLICY_FILES)) {
      for (const [id, text] of Object.entries(set)) {
        const doc = splitPolicy(id, text);
        expect(doc.title.length).toBeGreaterThan(0);
        expect(doc.rules.map((r) => r.line)).toEqual(doc.rules.map((_, i) => i + 1));
      }
    }
  });
  it("gives the enterprise template a lower discount limit than the shared one", () => {
    expect(splitPolicy("discounts", POLICY_FILES.shared.discounts).rules[0]!.content).toMatch(/15%/);
    expect(splitPolicy("discounts", POLICY_FILES.enterprise.discounts).rules[0]!.content).toMatch(/10%/);
  });
  it("joins an indented continuation line onto its rule", () => {
    const doc = splitPolicy("x", "# X\n\n1. First part\n   second part\n2. Two");
    expect(doc.rules).toEqual([{ line: 1, content: "First part second part" }, { line: 2, content: "Two" }]);
  });
  it.each([
    ["no title", "1. A rule", /title/],
    ["no rules", "# Title\n", /no numbered rules/],
    ["rules out of order", "# T\n1. a\n3. c", /out of order/],
    ["stray text", "# T\n1. a\nloose words", /neither the title/],
    ["too many rules", `# T\n${Array.from({ length: POLICY_LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. r`).join("\n")}`, /limit is 40/],
    ["a rule too long", `# T\n1. ${"x".repeat(POLICY_LIMITS.maxRuleChars + 1)}`, /limit is 1000/],
    ["a document too large", `# T\n1. ${"x".repeat(POLICY_LIMITS.maxDocumentChars)}`, /limit is 20000/],
  ])("refuses %s, saying what to fix", (_, text, message) => {
    expect(() => splitPolicy("x", text)).toThrow(PolicyFormatError);
    expect(() => splitPolicy("x", text)).toThrow(message);
  });
});
