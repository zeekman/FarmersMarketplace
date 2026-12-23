const request = require('supertest');
const express = require('express');

jest.mock('./db', () => ({
  query: jest.fn(),
}));

const db = require('./db');
const recommendationsRouter = require('./routes/recommendations');

function buildApp() {
  const app = express();
  app.use('/api/recommendations', recommendationsRouter);
  return app;
}

describe('GET /api/recommendations', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  it('returns top N related in-stock active products with reason tags', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            product_id: 2,
            name: 'Heirloom Tomatoes',
            farmer_id: 11,
            category: 'vegetables',
            price: '4.50',
            stock: 20,
            is_active: true,
            score: '0.82',
            reason: 'bought_together',
          },
          {
            product_id: 3,
            name: 'Basil',
            farmer_id: 12,
            category: 'herbs',
            price: '2.00',
            stock: 15,
            is_active: true,
            score: '0.61',
            reason: 'similar_category',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get('/api/recommendations')
      .query({ product_id: 1, limit: 2 });

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.recommendations)).toBe(true);
    expect(res.body.recommendations).toHaveLength(2);
    expect(res.body.recommendations[0]).toMatchObject({
      product_id: 2,
      reason: 'bought_together',
    });
    expect(res.body.recommendations[1]).toMatchObject({
      product_id: 3,
      reason: 'similar_category',
    });
    expect(db.query).toHaveBeenCalled();
  });

  it('prefers products from different farmers where possible', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            product_id: 5,
            name: 'Same Farmer Carrots',
            farmer_id: 10,
            category: 'vegetables',
            price: '3.00',
            stock: 10,
            is_active: true,
            score: '0.90',
            reason: 'bought_together',
          },
          {
            product_id: 6,
            name: 'Other Farmer Kale',
            farmer_id: 20,
            category: 'vegetables',
            price: '3.50',
            stock: 8,
            is_active: true,
            score: '0.70',
            reason: 'bought_together',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ farmer_id: 10 }] });

    const res = await request(app)
      .get('/api/recommendations')
      .query({ product_id: 4, limit: 1 });

    expect(res.status).toBe(200);
    expect(res.body.recommendations).toHaveLength(1);
    expect(res.body.recommendations[0].farmer_id).toBe(20);
  });

  it('returns 400 when product_id is missing', async () => {
    const res = await request(app).get('/api/recommendations');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/recommendations/for-me', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  it('blends recent views and purchases for returning users', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            product_id: 7,
            name: 'Honey',
            farmer_id: 30,
            category: 'pantry',
            price: '9.00',
            stock: 5,
            is_active: true,
            score: '0.75',
            reason: 'bought_together',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get('/api/recommendations/for-me')
      .set('x-user-id', '42');

    expect(res.status).toBe(200);
    expect(res.body.recommendations).toHaveLength(1);
    expect(res.body.recommendations[0].reason).toBe('bought_together');
  });

  it('falls back to popular items in the user region for cold-start users', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            product_id: 9,
            name: 'Seasonal Apples',
            farmer_id: 40,
            category: 'fruit',
            price: '5.00',
            stock: 12,
            is_active: true,
            score: '0.50',
            reason: 'popular',
          },
        ],
      });

    const res = await request(app)
      .get('/api/recommendations/for-me')
      .set('x-user-id', '99');

    expect(res.status).toBe(200);
    expect(res.body.recommendations).toHaveLength(1);
    expect(res.body.recommendations[0].reason).toBe('popular');
  });
});
