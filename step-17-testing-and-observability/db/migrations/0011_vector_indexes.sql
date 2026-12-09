-- 0011: HNSW VECTOR INDEXES (book field guide F4, Neon's pgvector docs).
--
-- Without an index, a search compares the question with EVERY passage of the
-- company and sorts them: exact, and at a dozen passages per company the
-- fastest plan there is (EXPLAIN shows a Seq Scan, then a top-N Sort; see
-- NOTES.md, prompt 8). It grows with the rows, though: a million passages is a
-- million distance calculations per question.
--
-- HNSW (Hierarchical Navigable Small World) builds a graph of near
-- neighbours, so a search walks the graph and looks at a few hundred vectors
-- instead of all of them. The trade: it is APPROXIMATE (it can miss a true
-- nearest neighbour), slower to build and larger on disk. Postgres's planner
-- uses it only when it's cheaper, so on today's small tables it still picks
-- the exact scan; the index is there for when a company has thousands of
-- passages or products.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the search
-- uses; an index built for another operator would never be used.
-- m = 16 and ef_construction = 64 are pgvector's defaults (connections per
-- node, and how hard the build looks for them).
--
-- One catch the book warns about (lesson 19.13): HNSW picks its nearest
-- candidates (40 by default, hnsw.ef_search) from EVERY company's rows first,
-- and the company filter runs after. In a shared table where one company has
-- 1% of the rows, most candidates belong to others and the search can return
-- fewer than three passages, silently. src/retrieval.ts therefore turns on
-- pgvector 0.8's iterative scan for each search transaction, so the index
-- keeps scanning until it has enough of the company's own rows.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
