/**
 * Product full-text search against real databases. SQLite always runs;
 * PostgreSQL runs when DATABASE_URL is set (as in the CI matrix).
 */
require('express-async-errors');
const express = require('express');
const request = require('supertest');
const helpers = require('./helpers/productSearchDb');
const { productSearch, snippetToHtml } = require('../src/db/dialect');

// The shared mock from jest.setup.js, pointed at a real database in beforeEach
const mockDb = require('../src/db/schema');

const app = express();
app.get('/search', require('../src/routes/listProducts'));
app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));

const dialects = [['SQLite', async () => helpers.openSqlite()]];
if (process.env.DATABASE_URL) {
  dialects.push(['PostgreSQL', () => helpers.openPostgres(process.env.DATABASE_URL)]);
}

describe.each(dialects)('product search on %s', (_name, open) => {
  let db;

  const search = async (q, extra = {}) => {
    const res = await request(app).get('/search').query({ q, ...extra });
    expect(res.body).not.toHaveProperty('error');
    return res.body;
  };
  const names = async (q, extra) => (await search(q, extra)).data.map((p) => p.name);
  const addProduct = (farmerId, name, description, category = 'other') =>
    db.query(
      'INSERT INTO products (farmer_id, name, description, category, price, quantity) VALUES ($1, $2, $3, $4, 2, 10)',
      [farmerId, name, description, category]
    );

  beforeEach(async () => {
    db = await open();
    mockDb.isPostgres = db.isPostgres;
    mockDb.query.mockImplementation(db.query);
    if (db.isPostgres) await helpers.applyMigration026(db);
    await db.query("INSERT INTO users (name) VALUES ('Sunrise Farm'), ('Shamba la Juma')");
    // Existing rows, so the migration has something to backfill
    await addProduct(1, 'Roma Tomatoes', 'Vine ripened and sweet', 'vegetables');
    await addProduct(1, 'Pasta sauce', 'Made from fresh tomatoes', 'pantry');
    await helpers.migrate(db);
    await addProduct(2, 'Maembe matamu', 'Maembe na nyanya kutoka shambani', 'matunda');
    await addProduct(2, 'طماطم طازجة', 'خضروات من المزرعة', 'خضار');
  });

  afterEach(() => db.close());

  it('matches word stems and ranks name matches above description matches', async () => {
    expect(await names('tomato')).toEqual(['Roma Tomatoes', 'Pasta sauce']);
  });

  it('indexes category and farm name', async () => {
    expect(await names('pantry')).toEqual(['Pasta sauce']);
    expect((await names('sunrise')).sort()).toEqual(['Pasta sauce', 'Roma Tomatoes']);
  });

  it('supports phrases, OR and exclusions', async () => {
    expect(await names('"fresh tomatoes"')).toEqual(['Pasta sauce']);
    expect(await names('tomato -pasta')).toEqual(['Roma Tomatoes']);
    expect((await names('sauce or maembe')).sort()).toEqual(['Maembe matamu', 'Pasta sauce']);
  });

  it('finds Swahili and Arabic listings', async () => {
    expect(await names('maembe', { lang: 'sw' })).toEqual(['Maembe matamu']);
    expect(await names('nyanya')).toEqual(['Maembe matamu']);
    expect(await names('tomato', { lang: 'sw' })).toHaveLength(2);
    expect(await names('طماطم', { lang: 'ar' })).toEqual(['طماطم طازجة']);
  });

  it('returns a highlighted, HTML-escaped snippet', async () => {
    await addProduct(1, 'Kale <img src=x onerror=alert(1)>', 'Leafy');
    const [kale] = (await search('kale')).data;
    expect(kale.highlight).toContain('<mark>Kale</mark>');
    expect(kale.highlight).not.toContain('<img');
    const [roma] = (await search('tomato')).data;
    expect(roma.highlight).toContain('<mark>Tomatoes</mark>');
  });

  it('follows product edits, deletes and farm renames', async () => {
    await db.query("UPDATE products SET name = 'Cucumbers' WHERE id = 1");
    expect(await names('roma')).toEqual([]);
    expect(await names('cucumber')).toEqual(['Cucumbers']);

    await db.query("UPDATE users SET name = 'Moonlight Acres' WHERE id = 1");
    expect(await names('sunrise')).toEqual([]);
    expect(await names('moonlight')).toHaveLength(2);

    await db.query('UPDATE products SET farmer_id = 2 WHERE id = 1');
    expect(await names('moonlight')).toEqual(['Pasta sauce']);

    await db.query('DELETE FROM products WHERE id = 1');
    expect(await names('cucumber')).toEqual([]);
  });

  it('combines with filters, pagination and ratings', async () => {
    await db.query('INSERT INTO reviews (product_id, rating) VALUES (1, 4), (1, 5)');
    const page = await search('tomato', { limit: 1, page: 1, sort: 'popular' });
    expect(page).toMatchObject({ total: 2, totalPages: 2 });
    expect(Number(page.data[0].avg_rating)).toBe(4.5);
    expect(Number(page.data[0].review_count)).toBe(2);
    expect((await search('tomato', { limit: 1, page: 2 })).data[0].name).toBe('Pasta sauce');
    expect(await names('tomato', { minPrice: 1, seller: 'Sunrise' })).toHaveLength(2);
    expect(await names('tomato', { maxPrice: 1 })).toEqual([]);
  });

  it.each(['"', '-', '* ( ) : ^', 'name:', "'; DROP TABLE products; --", 'a AND', '\0', 'NEAR(', 'or or', '-"x'])(
    'accepts awkward input %j',
    async (q) => {
      await search(q);
    }
  );

  it('rolls back and reapplies cleanly', async () => {
    await helpers.rollback(db);
    await db.query("UPDATE users SET name = 'Renamed' WHERE id = 1");
    await addProduct(1, 'Late kale', null);
    if (db.isPostgres) {
      const { rows } = await db.query(
        "SELECT name FROM products WHERE search_vector @@ to_tsquery('english', 'kale')"
      );
      expect(rows).toEqual([{ name: 'Late kale' }]);
    }
    await helpers.migrate(db);
    expect(await names('kale')).toEqual(['Late kale']);
    expect(await names('renamed')).toHaveLength(3);
  });

  if (_name === 'PostgreSQL') {
    it('stems Arabic', async () => {
      expect(await names('الطماطم')).toEqual(['طماطم طازجة']);
    });
  } else {
    it('stays in sync through INSERT OR REPLACE', async () => {
      await db.query(
        "INSERT OR REPLACE INTO products (id, farmer_id, name, price, quantity) VALUES (1, 1, 'Leeks', 1, 1)"
      );
      expect(await names('roma')).toEqual([]);
      expect(await names('leek')).toEqual(['Leeks']);
    });
  }
});

describe('dialect.productSearch', () => {
  it('picks the PostgreSQL text search configuration from the language or script', () => {
    expect(productSearch(true, 'tomato', '$1').condition).toBe(
      "p.search_vector @@ websearch_to_tsquery('english', $1)"
    );
    expect(productSearch(true, 'tomato', '$1', 'ar').condition).toContain("'arabic'");
    expect(productSearch(true, 'طماطم', '$1', 'en').condition).toContain("'arabic'");
    expect(productSearch(true, 'nyanya', '$1', 'sw-KE').condition).toContain("'simple'");
    expect(productSearch(true, 'x', '$1', "en'); DROP").condition).not.toContain('DROP');
  });

  it('translates web-search syntax to quoted FTS5 terms', () => {
    const match = (q) => productSearch(false, q, '$1').value;
    expect(match('red "fresh kale" -dried OR beet')).toBe(
      '(("red" AND "fresh kale") NOT "dried") OR (("beet"))'
    );
    expect(match('-only')).toBe('""');
  });

  it('passes a missing snippet through as null', () => {
    expect(snippetToHtml(null)).toBeNull();
  });
});
