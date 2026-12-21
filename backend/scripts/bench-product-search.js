#!/usr/bin/env node
/**
 * bench-product-search.js — latency of GET /api/products/search over HTTP.
 *
 * Seeds a throwaway PostgreSQL schema (dropped afterwards; existing tables are
 * not touched), then sends uncached requests to the real route handler. Exits
 * non-zero when p95 reaches the budget.
 *
 * Usage: DATABASE_URL=postgresql://... node scripts/bench-product-search.js
 * Env:   BENCH_PRODUCTS (50000), BENCH_REQUESTS (1000), BENCH_CONCURRENCY (1),
 *        BENCH_P95_MS (100)
 */
const { performance } = require('perf_hooks');
const { openPostgres, migrate, applyMigration026 } = require('../tests/helpers/productSearchDb');

const PRODUCTS = Number(process.env.BENCH_PRODUCTS || 50000);
const REQUESTS = Number(process.env.BENCH_REQUESTS || 1000);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 1);
const BUDGET_MS = Number(process.env.BENCH_P95_MS || 100);
const FARMERS = 500;
const BATCH = 5000;

const ADJECTIVES = ['Organic', 'Fresh', 'Sweet', 'Dried', 'Wild', 'Heirloom', 'Baby', 'Smoked', 'Raw', 'Golden'];
const CROPS = [
  'Tomatoes', 'Carrots', 'Kale', 'Spinach', 'Onions', 'Potatoes', 'Mangoes', 'Bananas', 'Avocados', 'Beans',
  'Maize', 'Rice', 'Honey', 'Milk', 'Eggs', 'Cassava', 'Peppers', 'Cabbages', 'Pineapples', 'Lemons',
  'Maembe', 'Nyanya', 'Viazi', 'Ndizi', 'Mahindi', 'طماطم', 'بصل', 'تمر', 'زيتون', 'ليمون',
];
const CATEGORIES = ['vegetables', 'fruits', 'grains', 'dairy', 'herbs', 'other'];
const WORDS = `harvested daily from our family fields using natural compost and careful irrigation picked
  ripe packed in reusable crates delivered within two days perfect for salads soups stews juicing baking
  grilling grown without pesticides on volcanic soil near the river by a small cooperative of growers
  mazao bora kutoka shambani yenye ladha nzuri طازجة من المزرعة عالية الجودة`.split(/\s+/);

// Common, selective, multi-word, phrase, exclusion, Swahili, Arabic and no-match
const QUERIES = [
  ['tomato'], ['organic'], ['fresh kale'], ['vegetables'], ['"family fields"'], ['mango or banana'],
  ['potatoes -dried'], ['sunrise farm 42'], ['heirloom carrots salad'], ['harvested daily'], ['zzzunknown'],
  ['maembe', 'sw'], ['mazao bora', 'sw'], ['nyanya', 'sw'], ['طماطم', 'ar'], ['الزيتون', 'ar'],
];

// Deterministic, so runs are comparable
let seed = 42;
const random = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

async function seedDatabase(db) {
  await applyMigration026(db);
  await db.query(
    "INSERT INTO users (name) SELECT 'Sunrise Farm ' || n FROM generate_series(1, $1::int) n",
    [FARMERS]
  );
  for (let done = 0; done < PRODUCTS; done += BATCH) {
    const rows = Array.from({ length: Math.min(BATCH, PRODUCTS - done) }, () => ({
      farmer_id: 1 + Math.floor(random() * FARMERS),
      name: `${pick(ADJECTIVES)} ${pick(CROPS)}`,
      description: Array.from({ length: 30 }, () => pick(WORDS)).join(' '),
      category: pick(CATEGORIES),
    }));
    await db.query(
      `INSERT INTO products (farmer_id, name, description, category, price, quantity)
       SELECT farmer_id, name, description, category, 2.5, 10
       FROM json_to_recordset($1) AS r(farmer_id int, name text, description text, category text)`,
      [JSON.stringify(rows)]
    );
  }
  await db.query(
    `INSERT INTO reviews (product_id, rating)
     SELECT 1 + n % $1::int, 1 + n % 5 FROM generate_series(1, $1::int * 2) n`,
    [PRODUCTS]
  );
  const started = performance.now();
  await migrate(db);
  console.log(`migration 043 on ${PRODUCTS} products: ${(performance.now() - started).toFixed(0)} ms`);
  await db.exec('VACUUM ANALYZE products');
  await db.exec('ANALYZE users');
  await db.exec('ANALYZE reviews');
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  delete process.env.REDIS_URL; // measure the query, not the cache

  const db = await openPostgres(process.env.DATABASE_URL);
  let server;
  try {
    await seedDatabase(db);

    // Give the route handler the seeded schema instead of the application database
    const schemaPath = require.resolve('../src/db/schema');
    require.cache[schemaPath] = { id: schemaPath, filename: schemaPath, loaded: true, exports: db };
    require('express-async-errors');
    const app = require('express')();
    app.get('/search', require('../src/routes/listProducts'));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/search`;

    const timings = new Map(QUERIES.map(([q]) => [q, { total: 0, ms: [] }]));
    const run = async (i) => {
      const [q, lang = 'en'] = QUERIES[i % QUERIES.length];
      const started = performance.now();
      const res = await fetch(`${base}?${new URLSearchParams({ q, lang })}`);
      const body = await res.json();
      const elapsed = performance.now() - started;
      if (!res.ok) throw new Error(`search ${JSON.stringify(q)} failed: ${res.status}`);
      timings.get(q).total = body.total;
      return [q, elapsed];
    };

    for (let i = 0; i < QUERIES.length * 2; i++) await run(i); // warm up
    let next = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < REQUESTS) {
          const [q, elapsed] = await run(next++);
          timings.get(q).ms.push(elapsed);
        }
      })
    );

    const row = (ms) => {
      const sorted = [...ms].sort((a, b) => a - b);
      return { p50: +percentile(sorted, 0.5).toFixed(1), p95: +percentile(sorted, 0.95).toFixed(1), max: +sorted.at(-1).toFixed(1) };
    };
    console.table(
      Object.fromEntries([...timings].map(([q, { total, ms }]) => [q, { matches: total, ...row(ms) }]))
    );
    const overall = row([...timings.values()].flatMap(({ ms }) => ms));
    console.log(`overall (${REQUESTS} requests, concurrency ${CONCURRENCY}):`, overall);
    if (overall.p95 >= BUDGET_MS) {
      console.error(`FAILED: p95 ${overall.p95} ms is not under ${BUDGET_MS} ms`);
      process.exitCode = 1;
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
