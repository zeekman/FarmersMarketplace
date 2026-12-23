/**
 * Public product shape and visibility rules for list, search and detail.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

// Only the write routes validate a body; the reads under test do not need it.
jest.mock('../src/middleware/validate', () => ({ product: (_req, _res, next) => next() }));

const mockDb = jest.requireMock('../src/db/schema');
const cache = jest.requireMock('../src/cache');

// Mount just the products router so unrelated routes cannot affect these tests.
const app = express();
app.use('/api/products', require('../src/routes/products'));

const SECRET = process.env.JWT_SECRET;
const bearer = (id, role) => `Bearer ${jwt.sign({ id, role }, SECRET)}`;
const OWNER = bearer(1, 'farmer');
const OTHER_FARMER = bearer(2, 'farmer');
const BUYER = bearer(3, 'buyer');
const ADMIN = bearer(4, 'admin');

const PUBLIC_ROW = {
  id: 7,
  farmer_id: 1,
  name: 'Tomatoes',
  description: 'Ripe',
  category: 'vegetables',
  category_id: 2,
  price: 2.5,
  quantity: 100,
  unit: 'kg',
  weight_kg: 1,
  image_url: '/uploads/tomato.jpg',
  video_url: null,
  nutrition: null,
  allergens: null,
  allowed_regions: null,
  grade: 'A',
  carbon_kg_per_unit: 0.4,
  pricing_type: 'unit',
  min_weight: null,
  max_weight: null,
  pricing_model: 'fixed',
  min_price: null,
  min_order_quantity: 1,
  max_order_per_buyer: null,
  flash_sale_price: null,
  flash_sale_starts_at: null,
  flash_sale_ends_at: null,
  is_preorder: false,
  preorder_delivery_date: null,
  harvest_date: null,
  best_before: null,
  batch_id: null,
  available_until: null,
  created_at: '2026-01-01T00:00:00Z',
  farmer_name: 'Joe',
  farmer_wallet: 'GFARMER',
  avg_rating: 4.5,
  review_count: 2,
};

const OWNER_ROW = {
  low_stock_threshold: 5,
  low_stock_alerted: false,
  available_from: null,
  active: true,
  geo_fencing_enabled: 0,
  geo_fence_lat: null,
  geo_fence_lng: null,
  geo_fence_radius_km: null,
};

const INTERNAL_ROW = {
  restock_notified_at: '2026-01-02',
  freshness_alerted_at: '2026-01-02',
  expiry_notified_at: '2026-01-02',
  expired_at: null,
  search_vector: "'tomato':1A",
  _ts_rank: 0.6,
  moderation_flag: 'review',
  internal_cost: 1.1,
  deleted_at: null,
  farmer_banned_at: null,
  farmer_active: 1,
  column_added_by_a_future_migration: 'secret',
};

const row = (overrides = {}) => ({ ...PUBLIC_ROW, ...OWNER_ROW, ...INTERNAL_ROW, ...overrides });
const PUBLIC_KEYS = Object.keys(PUBLIC_ROW).sort();
const OWNER_KEYS = [...PUBLIC_KEYS, ...Object.keys(OWNER_ROW)].sort();
const keysOf = (product) => Object.keys(product).sort();

// Answer by query rather than call order: authenticated requests look up the
// account first, and how often depends on the caller.
function mockProducts(...rows) {
  mockDb.query.mockImplementation(async (sql) => {
    if (sql.startsWith('SELECT active, banned_at FROM users')) {
      return { rows: [{ active: 1, banned_at: null }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*) as count')) return { rows: [{ count: String(rows.length) }], rowCount: 1 };
    return { rows, rowCount: rows.length };
  });
}

function get(url, authorization) {
  const req = request(app).get(url);
  return authorization ? req.set('Authorization', authorization) : req;
}

describe.each([
  ['list', '/api/products', (body) => body.data[0]],
  ['search', '/api/products/search?q=tomato', (body) => body.data[0]],
  ['detail', '/api/products/7', (body) => body.data],
])('product %s shape', (_name, url, pick) => {
  beforeEach(() => mockProducts(row()));

  it.each([
    ['anonymous', undefined],
    ['buyer', BUYER],
    ['another farmer', OTHER_FARMER],
  ])('returns exactly the public keys to %s', async (_who, authorization) => {
    const res = await get(url, authorization);
    expect(res.status).toBe(200);
    expect(keysOf(pick(res.body))).toEqual(PUBLIC_KEYS);
  });

  it.each([
    ['the owner', OWNER],
    ['an admin', ADMIN],
  ])('adds the owner keys, and nothing else, for %s', async (_who, authorization) => {
    const res = await get(url, authorization);
    expect(res.status).toBe(200);
    expect(keysOf(pick(res.body))).toEqual(OWNER_KEYS);
  });
});

describe('unavailable products', () => {
  const UNAVAILABLE = [
    ['scheduled for the future', { available_from: '2099-01-01T00:00:00Z' }],
    ['deactivated', { active: false }],
    ['from a banned farmer', { farmer_banned_at: '2026-01-01T00:00:00Z' }],
    ['from a deactivated farmer', { farmer_active: 0 }],
  ];

  describe.each(UNAVAILABLE)('%s', (_name, overrides) => {
    it.each([
      ['anonymous', undefined],
      ['buyer', BUYER],
      ['another farmer', OTHER_FARMER],
    ])('answers %s exactly like a missing product', async (_who, authorization) => {
      mockProducts();
      const missing = await get('/api/products/7', authorization);
      mockProducts(row(overrides));
      const hidden = await get('/api/products/7', authorization);

      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual(missing.body);
    });

    it.each([
      ['the owner', OWNER],
      ['an admin', ADMIN],
    ])('is visible to %s', async (_who, authorization) => {
      mockProducts(row(overrides));
      const res = await get('/api/products/7', authorization);
      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(7);
    });
  });

  it('shows a product whose scheduled date has passed', async () => {
    mockProducts(row({ available_from: '2020-01-01T00:00:00Z' }));
    const res = await get('/api/products/7');
    expect(res.status).toBe(200);
  });

  it('are filtered out of the count and page queries of the list', async () => {
    mockProducts();
    await get('/api/products');
    const queries = mockDb.query.mock.calls.map(([sql]) => sql);
    expect(queries).toHaveLength(2);
    for (const sql of queries) {
      expect(sql).toContain('p.available_from <=');
      expect(sql).toContain('CAST(p.active AS TEXT)');
      expect(sql).toContain('CAST(u.active AS TEXT)');
      expect(sql).toContain('u.banned_at IS NULL');
    }
  });
});

it('does not share a cached list between farmers', async () => {
  mockProducts(row());
  await get('/api/products', OWNER);
  await get('/api/products', OTHER_FARMER);
  const keys = cache.set.mock.calls.map(([key]) => key).filter((key) => key.startsWith('products:'));
  expect(new Set(keys).size).toBe(2);
});

it('rejects an invalid token on the detail route', async () => {
  const res = await get('/api/products/7', 'Bearer nonsense');
  expect(res.status).toBe(401);
});
