/**
 * Embeddings (book lesson 19.13 and field guide F4): text in, 1,024 numbers out.
 *
 * Two embedders share one shape:
 * - bge-m3 on Workers AI (`@cf/baai/bge-m3`), the real model. Inside the Worker
 *   it is called through the AI binding; from a laptop script (`pnpm embed`,
 *   `pnpm eval:retrieval`) through the REST API with an API token.
 * - test-lexicon-v1, a deterministic stand-in for tests and CI: no network,
 *   no Cloudflare login, the same numbers every run. It is not a model: it
 *   only proves the wiring (company, citations, threshold), not search quality.
 *
 * A question and the passages it is compared with must come from the SAME
 * model. Each model places text in its own space, so a vector from another
 * model, even one with 1,024 numbers, points somewhere meaningless and the
 * similarity is noise. That is why every stored vector records its model, and
 * a search only compares vectors from the model it is using.
 *
 * This file imports nothing from the Workers runtime, so Node scripts use it too.
 */

/** Every vector in this server has exactly this many numbers: bge-m3's size and the `vector(1024)` columns. */
export const EMBEDDING_DIMENSIONS = 1024;
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon-v1";

/** Up to this many texts go to the model in one call; longer lists are sent in batches. */
const BATCH_SIZE = 50;

export type Embedder = {
  /** Stored beside every vector, so vectors from two models are never compared. */
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
};

/** Thrown when the model returns something other than one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

/**
 * Fails loudly unless there is one vector per text and every vector has exactly
 * 1,024 finite numbers. A wrong model or a changed API then stops the load here,
 * with a clear message, instead of storing vectors that search can't use.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new EmbeddingError(`Expected ${expected} embeddings, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `Embedding ${i} has ${Array.isArray(vector) ? vector.length : "no"} numbers; this server needs exactly ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    if (!vector.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`Embedding ${i} holds something other than finite numbers.`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', passed as a query parameter and cast with ::vector. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Sends texts in batches and checks every batch's vectors. */
async function inBatches(texts: string[], call: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
  if (texts.some((t) => t.trim().length === 0)) throw new EmbeddingError("Can't embed an empty text.");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    out.push(...checkVectors(await call(batch), batch.length));
  }
  return out;
}

/** bge-m3 answers `{ shape: [n, 1024], data: number[][] }`. Anything else is an error. */
function vectorsFrom(response: unknown): unknown {
  const data = (response as { data?: unknown } | null)?.data;
  if (data === undefined) throw new EmbeddingError("Workers AI returned no embeddings (no `data` field).");
  return data;
}

/** The real model, through the Worker's AI binding (cloudflare.config.ts: AI: bindings.ai()). */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: WORKERS_AI_MODEL,
    embed: (texts) =>
      inBatches(texts, async (text) => vectorsFrom(await ai.run(WORKERS_AI_MODEL, { text }))),
  };
}

/**
 * The real model, from a laptop script, through the REST API. The token lives in
 * the git-ignored .env as WORKERS_AI_API_TOKEN (not CLOUDFLARE_API_TOKEN, which
 * Wrangler would also use for deploys). Needs Workers AI Read and Edit.
 */
export function restEmbedder(accountId: string, token: string, fetcher: typeof fetch = fetch): Embedder {
  if (!/^[0-9a-f]{32}$/.test(accountId)) throw new EmbeddingError("WORKERS_AI_ACCOUNT_ID should be a 32-character account id.");
  if (!token) throw new EmbeddingError("WORKERS_AI_API_TOKEN is empty. Put the token in .env (see .env.example).");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_AI_MODEL}`;
  return {
    model: WORKERS_AI_MODEL,
    embed: (texts) =>
      inBatches(texts, async (text) => {
        const response = await fetcher(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const body = (await response.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: { message?: string }[] } | null;
        if (!response.ok || !body?.success) {
          const reason = body?.errors?.map((e) => e.message).join("; ") || response.statusText;
          throw new EmbeddingError(`Workers AI refused the request (HTTP ${response.status}): ${reason}`);
        }
        return vectorsFrom(body.result);
      }),
  };
}

// ---------------------------------------------------------------------------
// The test embedder, test-lexicon-v1.
//
// Each word is lower-cased, trimmed of a plural ("deliveries" to "delivery", "rules" to "rule"), mapped through a short
// fixed list of synonyms to one canonical word, and hashed into one of the
// 1,024 slots; the vector is then scaled to length 1. Two texts are close when
// they share (canonical) words, so "PO" finds "purchase order" and "price cut"
// finds "discount", which is enough to test the wiring with no model. It can't
// know meaning the list doesn't spell out, which is why the real model is
// measured separately (pnpm eval:retrieval).
// ---------------------------------------------------------------------------

/** Words too common to say anything about a question. */
const STOP_WORDS = new Set(
  ("a an and are as at be by can do does for from has have how i if in is it its may me my of on or our so than that the " +
    "their them then there these they this to up us was we what when where which who will with without you your").split(" "),
);

/** Synonyms, each mapped to one canonical word. Multi-word phrases are joined with '_' first. */
const SYNONYMS: Record<string, string> = {
  po: "purchase_order", "purchase_order": "purchase_order",
  price_cut: "discount", markdown: "discount", rebate: "discount", "off": "discount", percent: "discount", "%": "discount",
  refund: "return", returned: "return", send_back: "return", give_back: "return", exchange: "return", opened: "open", unopened: "open",
  credit: "credit", pay_later: "credit", payment_term: "credit", due: "credit", invoice: "invoice", overdue: "late",
  late: "late", new_customer: "new_customer", first_order: "new_customer", first_time: "new_customer",
  approval: "approve", approve: "approve", approved: "approve", manager: "approve", sign_off: "approve",
  damaged: "damage", broken: "damage", spoiled: "damage", expired: "damage",
  cold: "chill", chilled: "chill", fridge: "chill", refrigerate: "chill", cool: "chill",
  clothes: "laundry", washing: "laundry", wash: "laundry", detergent: "laundry",
  chai: "tea", tea: "tea", dishes: "dish", plates: "dish", pots: "dish",
  paid: "pay", paying: "pay", send: "ship", sending: "ship", shipped: "ship", week: "day", reported: "report", hasn_t_paid: "late", not_paid: "late", unpaid: "late",
};
const PHRASES = Object.keys(SYNONYMS).filter((k) => k.includes("_")).map((k) => k.split("_"));

/** Lower-case words, phrases joined, synonyms mapped, stop words dropped. */
export function lexiconTokens(text: string): string[] {
  const words = text.toLowerCase().replace(/(\d+)\s*%/g, "$1 %").match(/[a-z0-9%]+/g) ?? [];
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const phrase = PHRASES.find((p) => p.every((w, j) => words[i + j] === w || words[i + j] === `${w}s`));
    if (phrase) {
      out.push(SYNONYMS[phrase.join("_")]!);
      i += phrase.length - 1;
      continue;
    }
    let word = words[i]!;
    if (word.length > 4 && word.endsWith("ies")) word = `${word.slice(0, -3)}y`;
    else if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    if (STOP_WORDS.has(word)) continue;
    out.push(SYNONYMS[word] ?? word);
  }
  return out;
}

/** FNV-1a: a small, stable string hash, the same in every runtime. */
function slot(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % EMBEDDING_DIMENSIONS;
}

/** One text's test vector: word counts in hashed slots, scaled to length 1 (all zeros for no words). */
export function lexiconVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of lexiconTokens(text)) vector[slot(token)]! += 1;
  const length = Math.hypot(...vector);
  // pgvector can't measure cosine distance to an all-zero vector, so a text
  // with no usable words gets a tiny constant vector instead: far from everything.
  if (length === 0) return vector.map((_, i) => (i === 0 ? 1e-6 : 0));
  return vector.map((x) => x / length);
}

export function testEmbedder(): Embedder {
  return { model: TEST_MODEL, embed: async (texts) => inBatches(texts, async (batch) => batch.map(lexiconVector)) };
}

/**
 * The embedder the Worker uses: the test embedder when EMBEDDINGS is "test"
 * (the test config sets it), otherwise bge-m3 through the AI binding.
 */
export function embedderFor(env: { EMBEDDINGS?: string; AI?: Ai }): Embedder {
  if (env.EMBEDDINGS === "test") return testEmbedder();
  if (!env.AI) throw new EmbeddingError("The AI binding is missing from cloudflare.config.ts.");
  return workersAiEmbedder(env.AI);
}
