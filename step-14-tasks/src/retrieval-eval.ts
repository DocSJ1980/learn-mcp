import { z } from "zod";

/**
 * Measuring retrieval (book lesson 19.16). The question set in
 * evals/retrieval.json is fixed: each question names the passage that must
 * come back in the top three, or "abstain". Two numbers come out:
 *
 * - found in the top three: answerable questions whose expected passage is
 *   among the (at most three) passages returned, out of all answerable ones;
 * - abstained when it should: off-topic questions where the search abstained.
 *
 * A change to the splitting, the model or the threshold that lowers either
 * number fails the build (test/retrieval-eval.test.ts, run by CI). This file
 * only scores; the callers do the searching, so the same scoring serves the
 * tests (test embedder, local Postgres) and `pnpm eval:retrieval` (bge-m3, Neon).
 */

export const RetrievalQuestion = z.strictObject({
  id: z.string(),
  company: z.enum(["shared", "enterprise"]),
  question: z.string().min(3),
  expected: z.union([z.literal("abstain"), z.strictObject({ document_id: z.string(), line: z.number().int().min(1) })]),
});
export type RetrievalQuestion = z.infer<typeof RetrievalQuestion>;

export const RetrievalQuestionSet = z.object({ about: z.string(), questions: z.array(RetrievalQuestion).min(1) });

/** What one search returned, before the threshold is applied: the nearest passages with their similarity. */
export type Ranked = { document_id: string; line: number; similarity: number }[];

export type QuestionResult = {
  id: string;
  question: string;
  expected: RetrievalQuestion["expected"];
  /** What the search returned at this threshold: the cited passages, or abstained. */
  returned: string[] | "abstain";
  best: number | null;
  pass: boolean;
};

export type EvalReport = {
  threshold: number;
  foundInTopThree: { passed: number; total: number };
  abstainedWhenItShould: { passed: number; total: number };
  /** Answerable questions that abstained wrongly (a lost answer), counted inside foundInTopThree's misses. */
  wrongAbstentions: number;
  results: QuestionResult[];
};

const cite = (p: { document_id: string; line: number }) => `${p.document_id}:${p.line}`;

/** Scores one question at a threshold, from the nearest passages its search found. */
export function scoreQuestion(q: RetrievalQuestion, ranked: Ranked, threshold: number): QuestionResult {
  const kept = ranked.slice(0, 3).filter((r) => r.similarity >= threshold);
  const returned = kept.length === 0 ? ("abstain" as const) : kept.map(cite);
  const pass = q.expected === "abstain" ? returned === "abstain" : returned !== "abstain" && returned.includes(cite(q.expected));
  return { id: q.id, question: q.question, expected: q.expected, returned, best: ranked[0]?.similarity ?? null, pass };
}

export function scoreSet(questions: RetrievalQuestion[], ranked: Map<string, Ranked>, threshold: number): EvalReport {
  const results = questions.map((q) => scoreQuestion(q, ranked.get(q.id) ?? [], threshold));
  const answerable = results.filter((r) => r.expected !== "abstain");
  const offTopic = results.filter((r) => r.expected === "abstain");
  return {
    threshold,
    foundInTopThree: { passed: answerable.filter((r) => r.pass).length, total: answerable.length },
    abstainedWhenItShould: { passed: offTopic.filter((r) => r.pass).length, total: offTopic.length },
    wrongAbstentions: answerable.filter((r) => r.returned === "abstain").length,
    results,
  };
}

export function reportAsText(r: EvalReport): string {
  const head =
    `threshold ${r.threshold.toFixed(2)}: found in the top three ${r.foundInTopThree.passed}/${r.foundInTopThree.total}, ` +
    `abstained when it should ${r.abstainedWhenItShould.passed}/${r.abstainedWhenItShould.total}`;
  const misses = r.results
    .filter((x) => !x.pass)
    .map((x) => `  MISS ${x.id} "${x.question}": expected ${typeof x.expected === "string" ? x.expected : cite(x.expected)}, got ${typeof x.returned === "string" ? x.returned : x.returned.join(", ")} (best ${x.best?.toFixed(3) ?? "n/a"})`);
  return [head, ...misses].join("\n");
}
