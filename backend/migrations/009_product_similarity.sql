-- 009_product_similarity.sql
-- Precomputed product-to-product similarity scores used by
-- GET /api/recommendations and GET /api/recommendations/for-me.
-- Populated nightly from co-purchases (orders in the last 180 days)
-- plus co-views (aggregateProductViews).

CREATE TABLE IF NOT EXISTS product_similarity (
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  related_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  score       DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_id, related_id),
  CONSTRAINT product_similarity_no_self CHECK (product_id <> related_id)
);

-- Fast top-N reads for a given product, ordered by score.
CREATE INDEX IF NOT EXISTS idx_product_similarity_product_score
  ON product_similarity (product_id, score DESC);

-- Supports reverse lookups / symmetric maintenance during the nightly job.
CREATE INDEX IF NOT EXISTS idx_product_similarity_related
  ON product_similarity (related_id);
