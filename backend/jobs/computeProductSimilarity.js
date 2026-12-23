'use strict';

/**
 * Nightly job: compute product_similarity(product_id, related_id, score)
 * from co-purchases (orders in the last 180 days) plus co-views
 * (aggregateProductViews).
 *
 * Score = normalized co-purchase weight + normalized co-view weight.
 * Rows are written symmetrically (A->B and B->A) so reads are a single
 * indexed lookup on product_id.
 */

const CO_PURCHASE_WINDOW_DAYS = 180;
const CO_PURCHASE_WEIGHT = 0.7;
const CO_VIEW_WEIGHT = 0.3;
const MAX_RELATED_PER_PRODUCT = 50;

function normalizePairs(pairCounts) {
  let max = 0;
  for (const count of pairCounts.values()) {
    if (count > max) max = count;
  }
  if (max === 0) return new Map();
  const normalized = new Map();
  for (const [key, count] of pairCounts.entries()) {
    normalized.set(key, count / max);
  }
  return normalized;
}

function pairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

async function computeProductSimilarity(db, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const windowStart = new Date(
    now.getTime() - CO_PURCHASE_WINDOW_DAYS * 24 * 60 * 60 * 1000
  );

  // 1. Co-purchases: products appearing together in the same order.
  const orderRows = await db.all(
    `SELECT oi.order_id AS order_id, oi.product_id AS product_id
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at >= ?
        AND o.status NOT IN ('cancelled', 'refunded')
      ORDER BY oi.order_id`,
    [windowStart.toISOString()]
  );

  const productsByOrder = new Map();
  for (const row of orderRows) {
    if (!row.product_id) continue;
    const list = productsByOrder.get(row.order_id) || new Set();
    list.add(row.product_id);
    productsByOrder.set(row.order_id, list);
  }

  const coPurchaseCounts = new Map();
  for (const products of productsByOrder.values()) {
    const ids = Array.from(products);
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const key = pairKey(ids[i], ids[j]);
        coPurchaseCounts.set(key, (coPurchaseCounts.get(key) || 0) + 1);
      }
    }
  }

  // 2. Co-views: products viewed by the same user (aggregateProductViews).
  const viewRows = await db.all(
    `SELECT user_id, product_id, view_count
       FROM aggregate_product_views
      WHERE user_id IS NOT NULL
        AND product_id IS NOT NULL`
  );

  const productsByUser = new Map();
  for (const row of viewRows) {
    const list = productsByUser.get(row.user_id) || new Map();
    const weight = Number(row.view_count) || 1;
    list.set(row.product_id, (list.get(row.product_id) || 0) + weight);
    productsByUser.set(row.user_id, list);
  }

  const coViewCounts = new Map();
  for (const productWeights of productsByUser.values()) {
    const ids = Array.from(productWeights.keys());
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const key = pairKey(ids[i], ids[j]);
        const weight = Math.min(
          productWeights.get(ids[i]),
          productWeights.get(ids[j])
        );
        coViewCounts.set(key, (coViewCounts.get(key) || 0) + weight);
      }
    }
  }

  const normalizedPurchases = normalizePairs(coPurchaseCounts);
  const normalizedViews = normalizePairs(coViewCounts);

  // 3. Combine into a single score per unordered pair.
  const combined = new Map();
  const allKeys = new Set([
    ...normalizedPurchases.keys(),
    ...normalizedViews.keys(),
  ]);
  for (const key of allKeys) {
    const score =
      CO_PURCHASE_WEIGHT * (normalizedPurchases.get(key) || 0) +
      CO_VIEW_WEIGHT * (normalizedViews.get(key) || 0);
    if (score > 0) combined.set(key, score);
  }

  // 4. Keep only the top N related products per product.
  const relatedByProduct = new Map();
  for (const [key, score] of combined.entries()) {
    const [a, b] = key.split(':');
    for (const [productId, relatedId] of [
      [a, b],
      [b, a],
    ]) {
      const list = relatedByProduct.get(productId) || [];
      list.push({ relatedId, score });
      relatedByProduct.set(productId, list);
    }
  }

  const rows = [];
  for (const [productId, list] of relatedByProduct.entries()) {
    list.sort((x, y) => y.score - x.score);
    for (const entry of list.slice(0, MAX_RELATED_PER_PRODUCT)) {
      rows.push({
        product_id: productId,
        related_id: entry.relatedId,
        score: Number(entry.score.toFixed(6)),
      });
    }
  }

  // 5. Replace the table contents atomically.
  await db.run('BEGIN TRANSACTION');
  try {
    await db.run('DELETE FROM product_similarity');
    for (const row of rows) {
      await db.run(
        `INSERT INTO product_similarity (product_id, related_id, score)
         VALUES (?, ?, ?)`,
        [row.product_id, row.related_id, row.score]
      );
    }
    await db.run('COMMIT');
  } catch (err) {
    await db.run('ROLLBACK');
    throw err;
  }

  return { pairs: rows.length, computedAt: now.toISOString() };
}

module.exports = {
  computeProductSimilarity,
  CO_PURCHASE_WINDOW_DAYS,
  MAX_RELATED_PER_PRODUCT,
};
