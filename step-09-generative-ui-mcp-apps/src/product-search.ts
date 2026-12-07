/**
 * The two product searches find_products can use, and how they are merged
 * (book lesson 19.14). Kept as plain SQL so the tool and the trial script
 * (pnpm eval:product-codes) run exactly the same queries.
 *
 * Both take the company as $1 and filter on it, inside the company's
 * transaction, so row-level security and the WHERE clause each keep the
 * search inside one company.
 */

/** Search by meaning: the product descriptions nearest the query's embedding. $2 vector, $3 model, $4 limit. */
export const MEANING_SQL = `
  SELECT p.product_id, p.name, p.sku, c.name AS category, p.description, p.list_price,
         1 - (p.description_embedding <=> $2::vector) AS similarity
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1 AND p.description_embedding_model = $3
   ORDER BY p.description_embedding <=> $2::vector
   LIMIT $4`;

/**
 * Search by words: Postgres full-text search over the code, name and
 * description. The query's words are OR-ed (any word may match) and ranked by
 * ts_rank, so "Do we stock SR-1011?" matches the code SR-1011 exactly, which
 * an embedding can't. $2 is the raw query text, $3 the limit.
 */
export const WORDS_SQL = `
  WITH q AS (
    SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS query
      FROM unnest(to_tsvector('english', $2)) AS t(lexeme)
  )
  SELECT p.product_id, p.name, p.sku, c.name AS category, p.description, p.list_price,
         ts_rank(to_tsvector('english', coalesce(p.sku, '') || ' ' || p.name || ' ' || coalesce(p.description, '')), q.query) AS rank
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    CROSS JOIN q
   WHERE p.org_id = $1 AND q.query IS NOT NULL
     AND to_tsvector('english', coalesce(p.sku, '') || ' ' || p.name || ' ' || coalesce(p.description, '')) @@ q.query
   ORDER BY rank DESC, p.product_id
   LIMIT $3`;

/**
 * Reciprocal rank fusion: each item scores 1 / (60 + rank) in every list it is
 * in, and the sums decide the merged order (60 is the usual constant). An item
 * near the top of either list rises; one in both rises most.
 */
export function rrf<T>(lists: T[][], k = 60): T[] {
  const score = new Map<T, number>();
  for (const list of lists) list.forEach((item, i) => score.set(item, (score.get(item) ?? 0) + 1 / (k + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([item]) => item);
}
