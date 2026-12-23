const express = require('express');
const router = express.Router();
const { sanitizeText } = require('../middleware/sanitize');

// In-memory stores (replace with DB models in production)
const reviews = [];
const reports = [];
const orders = []; // { id, userId, status, items: [{ productId }] }
const products = new Map(); // productId -> { averageRating, reviewCount }

const VERIFIED_STATUSES = ['delivered', 'completed'];
const MAX_REVIEW_LENGTH = 2000;

function recomputeProductRating(productId) {
  const visible = reviews.filter(r => r.productId === productId && !r.hidden);
  const count = visible.length;
  const avg = count > 0 ? visible.reduce((s, r) => s + r.rating, 0) / count : 0;
  products.set(productId, { averageRating: avg, reviewCount: count });
}

function findVerifiedOrder(userId, productId) {
  return orders.find(
    o => o.userId === userId && VERIFIED_STATUSES.includes(o.status) &&
      o.items.some(i => i.productId === productId)
  );
}

// POST /api/reviews
router.post('/', (req, res) => {
  const { orderId, productId, rating, text } = req.body || {};
  const userId = req.user && req.user.id;

  if (!userId) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'invalid_rating' });
  }

  const sanitizedText = sanitizeText(text || '');
  if (sanitizedText.length > MAX_REVIEW_LENGTH) {
    return res.status(400).json({ error: 'review_too_long' });
  }

  const order = orderId
    ? orders.find(o => o.id === orderId && o.userId === userId)
    : findVerifiedOrder(userId, productId);

  if (!order || !VERIFIED_STATUSES.includes(order.status) ||
      !order.items.some(i => i.productId === productId)) {
    return res.status(403).json({ error: 'not_verified_purchaser' });
  }

  // Unique constraint on (order_id, product_id)
  const existing = reviews.find(r => r.orderId === order.id && r.productId === productId);
  if (existing) {
    return res.status(409).json({ error: 'review_already_exists' });
  }

  const review = {
    id: reviews.length + 1,
    orderId: order.id,
    productId,
    userId,
    rating,
    text: sanitizedText,
    hidden: false,
    farmerReply: null,
    createdAt: new Date().toISOString(),
  };
  reviews.push(review);
  recomputeProductRating(productId);

  return res.status(201).json(review);
});

// POST /api/reviews/:id/report
router.post('/:id/report', (req, res) => {
  const review = reviews.find(r => r.id === Number(req.params.id));
  if (!review) {
    return res.status(404).json({ error: 'review_not_found' });
  }
  const { reason } = req.body || {};
  const report = {
    id: reports.length + 1,
    reviewId: review.id,
    reason: sanitizeText(reason || ''),
    reportedBy: req.user && req.user.id,
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  reports.push(report);
  return res.status(201).json(report);
});

// POST /api/reviews/:id/reply (farmer reply, one per review)
router.post('/:id/reply', (req, res) => {
  const review = reviews.find(r => r.id === Number(req.params.id));
  if (!review) {
    return res.status(404).json({ error: 'review_not_found' });
  }
  if (review.farmerReply) {
    return res.status(409).json({ error: 'reply_already_exists' });
  }
  const replyText = sanitizeText((req.body && req.body.text) || '');
  if (!replyText) {
    return res.status(400).json({ error: 'reply_required' });
  }
  review.farmerReply = {
    text: replyText,
    farmerId: req.user && req.user.id,
    createdAt: new Date().toISOString(),
  };
  return res.status(201).json(review.farmerReply);
});

// Admin moderation queue
router.get('/admin/queue', (req, res) => {
  const pending = reports.filter(r => r.status === 'pending');
  return res.json(pending);
});

// Admin hide review
router.post('/admin/:id/hide', (req, res) => {
  const review = reviews.find(r => r.id === Number(req.params.id));
  if (!review) {
    return res.status(404).json({ error: 'review_not_found' });
  }
  review.hidden = true;
  recomputeProductRating(review.productId);
  reports.filter(r => r.reviewId === review.id).forEach(r => { r.status = 'resolved'; });
  return res.json(review);
});

// Admin restore review
router.post('/admin/:id/restore', (req, res) => {
  const review = reviews.find(r => r.id === Number(req.params.id));
  if (!review) {
    return res.status(404).json({ error: 'review_not_found' });
  }
  review.hidden = false;
  recomputeProductRating(review.productId);
  return res.json(review);
});

// DELETE /api/reviews/:id
router.delete('/:id', (req, res) => {
  const idx = reviews.findIndex(r => r.id === Number(req.params.id));
  if (idx === -1) {
    return res.status(404).json({ error: 'review_not_found' });
  }
  const [removed] = reviews.splice(idx, 1);
  recomputeProductRating(removed.productId);
  return res.status(204).send();
});

module.exports = router;
