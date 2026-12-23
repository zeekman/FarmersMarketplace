const request = require('supertest');
const express = require('express');

jest.mock('../models', () => ({
  Review: {
    findOne: jest.fn(),
    create: jest.fn(),
    findByPk: jest.fn(),
    findAll: jest.fn(),
    update: jest.fn(),
  },
  Order: {
    findOne: jest.fn(),
  },
  OrderItem: {
    findOne: jest.fn(),
  },
  Product: {
    findByPk: jest.fn(),
  },
  User: {
    findByPk: jest.fn(),
  },
}));

jest.mock('../middleware/auth', () => ({
  authenticate: (req, res, next) => {
    req.user = { id: 1, role: 'buyer' };
    next();
  },
  authorize: () => (req, res, next) => next(),
}));

jest.mock('../middleware/sanitize', () => ({
  sanitizeText: (text) => String(text || '').replace(/<[^>]*>/g, '').trim(),
}));

const { Review, Order, OrderItem, Product } = require('../models');
const reviewsRouter = require('../routes/reviews');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/reviews', reviewsRouter);
  return app;
};

describe('reviews routes', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  describe('POST /api/reviews', () => {
    it('returns 403 not_verified_purchaser when caller has no delivered/completed order', async () => {
      Order.findOne.mockResolvedValue(null);

      const res = await request(app)
        .post('/api/reviews')
        .send({ productId: 10, rating: 5, text: 'Great product' });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('not_verified_purchaser');
      expect(Review.create).not.toHaveBeenCalled();
    });

    it('rejects ratings that are not integers between 1 and 5', async () => {
      Order.findOne.mockResolvedValue({ id: 5, status: 'delivered' });
      OrderItem.findOne.mockResolvedValue({ id: 7, orderId: 5, productId: 10 });

      const res = await request(app)
        .post('/api/reviews')
        .send({ productId: 10, rating: 6, text: 'Too high' });

      expect(res.status).toBe(400);
      expect(Review.create).not.toHaveBeenCalled();
    });

    it('sanitizes text and caps it at 2000 characters', async () => {
      Order.findOne.mockResolvedValue({ id: 5, status: 'completed' });
      OrderItem.findOne.mockResolvedValue({ id: 7, orderId: 5, productId: 10 });
      Review.findOne.mockResolvedValue(null);
      Review.create.mockResolvedValue({ id: 1, productId: 10, rating: 4, text: 'clean' });
      Product.findByPk.mockResolvedValue({ id: 10, update: jest.fn() });

      const longText = '<script>alert(1)</script>' + 'a'.repeat(2500);
      const res = await request(app)
        .post('/api/reviews')
        .send({ productId: 10, rating: 4, text: longText });

      expect(res.status).toBe(201);
      const created = Review.create.mock.calls[0][0];
      expect(created.text).not.toContain('<script>');
      expect(created.text.length).toBeLessThanOrEqual(2000);
    });

    it('prevents duplicate reviews for the same order item', async () => {
      Order.findOne.mockResolvedValue({ id: 5, status: 'delivered' });
      OrderItem.findOne.mockResolvedValue({ id: 7, orderId: 5, productId: 10 });
      Review.findOne.mockResolvedValue({ id: 99, orderId: 5, productId: 10 });

      const res = await request(app)
        .post('/api/reviews')
        .send({ productId: 10, rating: 5, text: 'Again' });

      expect(res.status).toBe(409);
      expect(Review.create).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/reviews/:id/report', () => {
    it('reports a review for moderation', async () => {
      const review = { id: 3, update: jest.fn().mockResolvedValue(true) };
      Review.findByPk.mockResolvedValue(review);

      const res = await request(app)
        .post('/api/reviews/3/report')
        .send({ reason: 'spam' });

      expect(res.status).toBe(200);
      expect(review.update).toHaveBeenCalledWith(
        expect.objectContaining({ reported: true, reportReason: 'spam' })
      );
    });

    it('returns 404 when review does not exist', async () => {
      Review.findByPk.mockResolvedValue(null);

      const res = await request(app)
        .post('/api/reviews/999/report')
        .send({ reason: 'spam' });

      expect(res.status).toBe(404);
    });
  });
});
