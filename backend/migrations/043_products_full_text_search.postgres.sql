-- Migration: 043_products_full_text_search (PostgreSQL)
-- Replaces the English-only search_vector from 026 with one that also covers the
-- farm name and indexes Swahili and Arabic.
--
-- Every row is rewritten, which can outlast the app pool's statement_timeout.
SET LOCAL statement_timeout = 0;

-- A generated column can only read its own row, so the farm name (the farmer's
-- users.name) is copied onto products and kept in sync by the triggers below.
ALTER TABLE products ADD COLUMN IF NOT EXISTS farm_name TEXT;

UPDATE products p SET farm_name = u.name
FROM users u
WHERE u.id = p.farmer_id AND p.farm_name IS DISTINCT FROM u.name;

CREATE OR REPLACE FUNCTION products_set_farm_name() RETURNS trigger AS $$
BEGIN
  SELECT name INTO NEW.farm_name FROM users WHERE id = NEW.farmer_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS products_set_farm_name ON products;
CREATE TRIGGER products_set_farm_name
  BEFORE INSERT OR UPDATE OF farmer_id, farm_name ON products
  FOR EACH ROW EXECUTE FUNCTION products_set_farm_name();

CREATE OR REPLACE FUNCTION users_sync_farm_name() RETURNS trigger AS $$
BEGIN
  UPDATE products SET farm_name = NEW.name WHERE farmer_id = NEW.id;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_sync_farm_name ON users;
CREATE TRIGGER users_sync_farm_name
  AFTER UPDATE OF name ON users
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
  EXECUTE FUNCTION users_sync_farm_name();

-- english: English stems. arabic: Arabic stems. simple: unstemmed words, for
-- Swahili, which PostgreSQL has no dictionary for.
DROP INDEX IF EXISTS products_search_vector_gin;
ALTER TABLE products
  DROP COLUMN IF EXISTS search_vector,
  ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (
    setweight(
      to_tsvector('english', coalesce(name, '')) ||
      to_tsvector('arabic', coalesce(name, '')) ||
      to_tsvector('simple', coalesce(name, '')), 'A') ||
    setweight(
      to_tsvector('english', coalesce(description, '')) ||
      to_tsvector('arabic', coalesce(description, '')) ||
      to_tsvector('simple', coalesce(description, '')), 'B') ||
    setweight(
      to_tsvector('english', coalesce(category, '')) ||
      to_tsvector('arabic', coalesce(category, '')) ||
      to_tsvector('simple', coalesce(category, '')), 'C') ||
    setweight(
      to_tsvector('english', coalesce(farm_name, '')) ||
      to_tsvector('arabic', coalesce(farm_name, '')) ||
      to_tsvector('simple', coalesce(farm_name, '')), 'D')
  ) STORED;

CREATE INDEX products_search_vector_gin ON products USING GIN (search_vector);
