-- Migration: 043_products_full_text_search (SQLite)
-- FTS5 index over name, description, category and farm name (the farmer's
-- users.name). The PostgreSQL version lives in the .postgres.sql overlay.
--
-- "porter" stems English; unicode61 splits Swahili and Arabic on word
-- boundaries. 'Mn' keeps Arabic vowel marks inside words instead of splitting.

CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
  name,
  description,
  category,
  farm_name,
  tokenize = "porter unicode61 remove_diacritics 2 categories 'L* N* Co Mn'"
);

DELETE FROM products_fts;
INSERT INTO products_fts (rowid, name, description, category, farm_name)
SELECT p.id, p.name, p.description, p.category, u.name
FROM products p LEFT JOIN users u ON u.id = p.farmer_id;

-- Deleting first keeps INSERT OR REPLACE correct: SQLite does not fire delete
-- triggers for the replaced row by default.
CREATE TRIGGER IF NOT EXISTS products_fts_after_insert AFTER INSERT ON products BEGIN
  DELETE FROM products_fts WHERE rowid = NEW.id;
  INSERT INTO products_fts (rowid, name, description, category, farm_name)
  VALUES (NEW.id, NEW.name, NEW.description, NEW.category,
          (SELECT name FROM users WHERE id = NEW.farmer_id));
END;

CREATE TRIGGER IF NOT EXISTS products_fts_after_update
AFTER UPDATE OF id, name, description, category, farmer_id ON products BEGIN
  DELETE FROM products_fts WHERE rowid IN (OLD.id, NEW.id);
  INSERT INTO products_fts (rowid, name, description, category, farm_name)
  VALUES (NEW.id, NEW.name, NEW.description, NEW.category,
          (SELECT name FROM users WHERE id = NEW.farmer_id));
END;

CREATE TRIGGER IF NOT EXISTS products_fts_after_delete AFTER DELETE ON products BEGIN
  DELETE FROM products_fts WHERE rowid = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS products_fts_after_farm_rename
AFTER UPDATE OF name ON users WHEN OLD.name IS NOT NEW.name BEGIN
  UPDATE products_fts SET farm_name = NEW.name
  WHERE rowid IN (SELECT id FROM products WHERE farmer_id = NEW.id);
END;
