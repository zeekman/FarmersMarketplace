const express = require('express');
const router = express.Router();
const db = require('../db');
const { aggregateProductViews } = require('../utils/analytics');

const DEFAULT_LIMIT = 8;
const CO_PURCHASE_WINDOW_DAYS = 180;

/**
 * Compute product_similarity from co-purchases (last 180 days) and co-views.
 * Exposed so a nightly job can invoke it.
 */
async function computeProductSimilarity() {
  const coPurchaseRows = await db.query(
    `SELECT a.product_id AS product_id,
            b.product_id AS related_id,
            COUNT(*)::float AS co_purchases
       FROM order_items a
       JOIN order_items b
         ON a.order_id = b.order_id
        AND a.product_id <> b.product_id
       JOIN orders o ON o.id = a.order_id
      WHERE o.created_at >= NOW() - INTERVAL '${CO_PURCHASE_WINDOW_DAYS} days'
      GROUP BY a.product_id, b.product_id`
  );

  const coViewRows = await db.query(
    `SELECT v1.product_id AS product_id,
            v2.product_id AS related_id,
            COUNT(*)::float AS co_views
       FROM product_views v1
       JOIN product_views v2
         ON v1.user_id = v2.user_id
        AND v1.product_id <> v2.product_id
      WHERE v1.viewed_at >= NOW() - INTERVAL '${CO_PURCHASE_WINDOW_DAYS} days'
      GROUP BY v1.product_id, v2.product_id`
  );

  const scores = new Map();
  const add = (productId, relatedId, weight) => {
    const key = `${productId}:${relatedId}`;
    scores.set(key, (scores.get(key) || 0) + weight);
  };

  for (const row of coPurchaseRows.rows || coPurchaseRows) {
    add(row.product_id, row.related_id, Number(row.co_purchases) * 3);
  }
  for (const row of coViewRows.rows || coViewRows) {
    add(row.product_id, row.related_id, Number(row.co_views));
  }

  await db.query('DELETE FROM product_similarity');
  for (const [key, score] of scores.entries()) {
    const [productId, relatedId] = key.split(':');
    await db.query(
      'INSERT INTO product_similarity (product_id, related_id, score) VALUES ($1, $2, $3)',
      [productId, relatedId, score]
    );
  }
  return scores.size;
}

async function fetchRelated(productId, limit) {
  const result = await db.query(
    `SELECT p.id, p.name, p.price, p.farmer_id, p.category_id,
            ps.score,
            CASE WHEN ps.score >= 3 THEN 'bought_together' ELSE 'similar_category' END AS reason
       FROM product_similarity ps
       JOIN products p ON p.id = ps.related_id
      WHERE ps.product_id = $1
        AND p.active = true
        AND p.stock > 0
      ORDER BY ps.score DESC
      LIMIT $2`,
    [productId, limit]
  );
  return result.rows || result;
}

async function fetchPopularByRegion(region, limit) {
  const result = await db.query(
    `SELECT p.id, p.name, p.price, p.farmer_id, p.category_id,
            'popular' AS reason
       FROM products p
       JOIN farmers f ON f.id = p.farmer_id
      WHERE p.active = true
        AND p.stock > 0
        AND ($1::text IS NULL OR f.region = $1)
      ORDER BY p.popularity_score DESC NULLS LAST
      LIMIT $2`,
    [region || null, limit]
  );
  return result.rows || result;
}

router.get('/', async (req, res) => {
  try {
    const productId = req.query.product_id;
    const limit = Math.min(Number(req.query.limit) || DEFAULT_LIMIT, 50);
    if (!productId) {
      return res.status(400).json({ error: 'product_id is required' });
    }

    const related = await fetchRelated(productId, limit);
    res.json({ recommendations: related });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load recommendations' });
  }
});

router.get('/for-me', async (req, res) => {
  try {
    const userId = req.user && req.user.id;
    const limit = Math.min(Number(req.query.limit) || DEFAULT_LIMIT, 50);

    if (!userId) {
      const popular = await fetchPopularByRegion(req.query.region, limit);
      return res.json({ recommendations: popular });
    }

    const recentViews = await db.query(
      `SELECT product_id FROM product_views
        WHERE user_id = $1
        ORDER BY viewed_at DESC
        LIMIT 10`,
      [userId]
    );
    const recentPurchases = await db.query(
      `SELECT oi.product_id FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
        WHERE o.user_id = $1
        ORDER BY o.created_at DESC
        LIMIT 10`,
      [userId]
    );

    const seedIds = [
      ...(recentViews.rows || recentViews).map((r) => r.product_id),
      ...(recentPurchases.rows || recentPurchases).map((r) => r.product_id),
    ];

    if (seedIds.length === 0) {
      const popular = await fetchPopularByRegion(req.query.region, limit);
      return res.json({ recommendations: popular });
    }

    const result = await db.query(
      `SELECT p.id, p.name, p.price, p.farmer_id, p.category_id,
              SUM(ps.score) AS score,
              CASE WHEN MAX(ps.score) >= 3 THEN 'bought_together' ELSE 'similar_category' END AS reason
         FROM product_similarity ps
         JOIN products p ON p.id = ps.related_id
        WHERE ps.product_id = ANY($1::int[])
          AND p.active = true
          AND p.stock > 0
          AND NOT (p.id = ANY($1::int[]))
        GROUP BY p.id, p.name, p.price, p.farmer_id, p.category_id
        ORDER BY score DESC
        LIMIT $2`,
      [seedIds, limit]
    );

    res.json({ recommendations: result.rows || result });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load recommendations' });
  }
});

module.exports = router;
module.exports.computeProductSimilarity = computeProductSimilarity;
