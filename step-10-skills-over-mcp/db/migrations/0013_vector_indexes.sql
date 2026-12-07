-- 0013: HNSW indexes for search by meaning (book lesson 19.14, field guide F4).
--
-- At this size (about 20 passages and 13 products per company) Postgres doesn't
-- use them: it finds the company's rows through the primary key and sorts them
-- exactly, which is fast and never misses (pnpm explain:search shows the plan).
-- An HNSW index starts to matter when one search would otherwise compare
-- thousands of vectors: then it walks a graph of near neighbours instead,
-- trading a little exactness for speed. It is built now because building it
-- later, on many rows, is slow.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the searches
-- use; an index built for another operator would never be chosen. Defaults
-- m = 16, ef_construction = 64. The index holds no company: every search still
-- filters on org_id and runs under row-level security. For a company with
-- many thousands of passages, turn on hnsw.iterative_scan so the filter
-- doesn't starve the index of matches.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);
