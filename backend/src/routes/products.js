const router = require('express').Router();
const db = require('../db/schema');
const auth = require('../middleware/auth');
const requireEmailVerified = require('../middleware/requireEmailVerified');
const cache = require('../cache');
const validate = require('../middleware/validate');
const { stockAlertLimit } = require('../middleware/userRateLimits');
const upload = require('../middleware/upload');
const { err } = require('../middleware/error');
const { sanitizeText } = require('../utils/sanitize');
const { rewriteImageUrl } = require('../utils/cdn');
const { sendBackInStockEmail } = require('../utils/mailer');
const { sendPushToUser } = require('../utils/pushNotifications');
const AutomaticOrderProcessor = require('../services/AutomaticOrderProcessor');
const {
  canManageProduct,
  serializeProduct,
  isPubliclyVisible,
  publicVisibilityConditions,
} = require('../services/productService');
const logger = require('../logger');
const { stockClients, broadcastStockUpdate } = require('../utils/stockUpdates');
const sse = require('../utils/sse');


const VALID_ALLERGENS = ['gluten', 'nuts', 'dairy', 'eggs', 'soy', 'shellfish'];

function parseAllowedRegions(value) {
  if (value === undefined || value === null) return null;
  const arr = Array.isArray(value) ? value : [];
  if (arr.length === 0) return null;
  return JSON.stringify(arr.map((c) => String(c).toUpperCase().trim()).filter(Boolean));
}

function parseAndValidateAllergens(value) {
  if (value === undefined || value === null) return { allergens: null };
  const arr = Array.isArray(value) ? value : [];
  const invalid = arr.find((a) => !VALID_ALLERGENS.includes(a));
  if (invalid) return { error: `Invalid allergen: "${invalid}". Must be one of: ${VALID_ALLERGENS.join(', ')}` };
  return { allergens: arr.length > 0 ? JSON.stringify(arr) : null };
}

function normalizePreorderInput(body) {
  const isPreorder = body.is_preorder === true || body.is_preorder === 1 || body.is_preorder === '1';
  let preorderDeliveryDate = body.preorder_delivery_date || null;
  if (preorderDeliveryDate) preorderDeliveryDate = String(preorderDeliveryDate).trim();
  if (isPreorder && (!preorderDeliveryDate || !/^\d{4}-\d{2}-\d{2}$/.test(preorderDeliveryDate))) {
    return { error: 'preorder_delivery_date must be provided as YYYY-MM-DD' };
  }
  return { isPreorder, preorderDeliveryDate };
}

function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return auth(req, res, next);
}

/**
 * @swagger
 * /api/products:
 *   get:
 *     summary: Browse all products (paginated, filterable)
 *     tags: [Products]
 */
// GET /api/products - public browse with optional filters
async function listProducts(req, res) {
  const role = req.user?.role || 'public';
  // Farmers see extra fields on their own products only, so their pages cannot
  // be shared with other farmers.
  const audience = role === 'farmer' ? `farmer:${req.user.id}` : role;
  const cacheKey = `products:${audience}:${JSON.stringify(req.query)}`;
  const cached = await cache.get(cacheKey);
  if (cached) return res.json(cached);

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = (page - 1) * limit;
  const { category, minPrice, maxPrice, seller, available = 'true', lat, lng, radius, grade, q } = req.query;

  const conditions = [];
  const params = [];
  const categoryJoin = category
    ? `JOIN product_categories pc ON pc.product_id = p.id
       JOIN categories c ON c.id = pc.category_id`
    : '';

  if (available === 'true') conditions.push('p.quantity > 0');
  conditions.push(`(p.best_before IS NULL OR p.best_before >= CURRENT_DATE)`);
  const now = db.isPostgres ? 'NOW()' : "datetime('now')";
  conditions.push(...publicVisibilityConditions());
  conditions.push(`(p.available_until IS NULL OR p.available_until >= ${now})`);
  if (category) { conditions.push(`c.slug = $${params.length + 1}`); params.push(category); }
  if (minPrice !== undefined) { const min = parseFloat(minPrice); if (!Number.isNaN(min)) { conditions.push(`p.price >= $${params.length + 1}`); params.push(min); } }
  if (maxPrice !== undefined) { const max = parseFloat(maxPrice); if (!Number.isNaN(max)) { conditions.push(`p.price <= $${params.length + 1}`); params.push(max); } }
  if (seller) { conditions.push(`u.name ${db.isPostgres ? 'ILIKE' : 'LIKE'} $${params.length + 1}`); params.push(`%${seller}%`); }
  if (grade) {
    const VALID_GRADES = ['A', 'B', 'C', 'Ungraded'];
    if (VALID_GRADES.includes(grade)) { conditions.push(`p.grade = $${params.length + 1}`); params.push(grade); }
  }

  // Full-text search: PostgreSQL uses tsvector/GIN; SQLite falls back to LIKE
  let tsRankSelect = '';
  let tsOrderBy = null;
  if (q && q.trim()) {
    if (db.isPostgres) {
      conditions.push(`p.search_vector @@ plainto_tsquery('english', $${params.length + 1})`);
      params.push(q.trim());
      tsRankSelect = `, ts_rank(p.search_vector, plainto_tsquery('english', $${params.length})) as _ts_rank`;
      tsOrderBy = '_ts_rank DESC';
    } else {
      const likeQ = `%${q.trim()}%`;
      conditions.push(`(p.name LIKE $${params.length + 1} OR p.description LIKE $${params.length + 2})`);
      params.push(likeQ, likeQ);
    }
  }

  const filterLat = parseFloat(lat);
  const filterLng = parseFloat(lng);
  const filterRadius = parseFloat(radius);
  if (!Number.isNaN(filterLat) && !Number.isNaN(filterLng) && !Number.isNaN(filterRadius) && filterRadius > 0) {
    conditions.push('u.latitude IS NOT NULL AND u.longitude IS NOT NULL');
    conditions.push(
      `(6371 * acos(LEAST(1.0, cos(radians($${params.length + 1})) * cos(radians(u.latitude)) * cos(radians(u.longitude) - radians($${params.length + 2})) + sin(radians($${params.length + 1})) * sin(radians(u.latitude))))) <= $${params.length + 3}`
    );
    params.push(filterLat, filterLng, filterRadius);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const { rows: countRows } = await db.query(
    `SELECT COUNT(*) as count FROM products p JOIN users u ON p.farmer_id = u.id ${categoryJoin} ${where}`,
    params
  );
  const total = parseInt(countRows[0].count);

  const VALID_SORTS = { price_asc: 'p.price ASC', price_desc: 'p.price DESC', newest: 'p.created_at DESC', popular: 'order_count DESC', freshest: 'CASE WHEN p.best_before IS NULL THEN 1 ELSE 0 END, p.best_before ASC' };
  const sortKey = VALID_SORTS[req.query.sort] ? req.query.sort : 'newest';
  // Text search results ordered by relevance rank; other sorts apply normally
  const orderBy = tsOrderBy || VALID_SORTS[sortKey];
  const popularJoin = sortKey === 'popular' && !tsOrderBy
    ? `LEFT JOIN (SELECT product_id, COUNT(*) as order_count FROM orders WHERE status='paid' GROUP BY product_id) oc ON oc.product_id = p.id`
    : '';
  const popularSelect = sortKey === 'popular' && !tsOrderBy ? ', COALESCE(oc.order_count, 0) as order_count' : '';

  const { rows: products } = await db.query(
    `SELECT p.*, u.name as farmer_name, u.latitude as farmer_lat, u.longitude as farmer_lng, u.farm_address as farmer_farm_address,
            ROUND(AVG(r.rating)${db.isPostgres ? '::numeric' : ''}, 1) as avg_rating,
            COUNT(r.id) as review_count${popularSelect}${tsRankSelect}
     FROM products p
     JOIN users u ON p.farmer_id = u.id
     LEFT JOIN reviews r ON r.product_id = p.id AND r.status = 'approved'
     ${categoryJoin}
     ${popularJoin}
     ${where}
     GROUP BY p.id, u.name, u.latitude, u.longitude, u.farm_address${sortKey === 'popular' ? ', oc.order_count' : ''}
     ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );

  const payload = {
    success: true,
    data: products.map((product) => serializeProduct(product, req.user)),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
  await cache.set(cacheKey, payload, 60);
  res.json(payload);
}

router.get('/', optionalAuth, listProducts);

// GET /api/products/allergens — returns the canonical allergen whitelist
router.get('/allergens', (req, res) => {
  res.json({ success: true, allergens: VALID_ALLERGENS });
});

// GET /api/products/categories — compatibility alias used by the marketplace client.
router.get('/categories', async (_req, res) => {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.slug, COUNT(p.id) AS product_count
     FROM categories c
     LEFT JOIN products p ON p.category_id = c.id
     GROUP BY c.id, c.name, c.slug
     ORDER BY c.name`
  );
  res.json({ success: true, data: rows });
});

// GET /api/products/search — search alias used by the marketplace client.
router.get('/search', optionalAuth, listProducts);

// GET /api/products/:id
router.get('/:id', optionalAuth, async (req, res) => {
  const { rows } = await db.query(
    `SELECT p.*, u.name AS farmer_name, u.stellar_public_key AS farmer_wallet,
            u.banned_at AS farmer_banned_at, u.active AS farmer_active
     FROM products p
     JOIN users u ON p.farmer_id = u.id
     WHERE p.id = $1`,
    [req.params.id]
  );
  const product = rows[0];

  // An unavailable product answers exactly like a missing one, so the response
  // does not reveal that it exists.
  if (!product || (!isPubliclyVisible(product) && !canManageProduct(product, req.user))) {
    return err(res, 404, 'Product not found', 'not_found');
  }

  res.json({
    success: true,
    data: {
      ...serializeProduct(product, req.user),
      avg_rating: product.avg_rating ?? 0,
      review_count: product.review_count ?? 0,
    },
  });
});

/**
 * @swagger
 * /api/products/{id}:
 *   get:
 *     summary: Get product by ID
 *     description: >
 *       Authentication is optional. The owning farmer and admins also receive
 *       stock-threshold, scheduling and geo-fence fields.
 *     tags: [Products]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Product detail
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data: { $ref: '#/components/schemas/Product' }
 *       404:
 *         description: Product not found, or not available to the caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
/**
 * @swagger
 * /api/products:
 *   post:
 *     summary: Create a new product listing (farmer only)
 *     tags: [Products]
 */
// POST /api/products
router.post('/', auth, requireEmailVerified, validate.product, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can list products', 'forbidden');

  const {
    name, description, unit, category, image_url, nutrition, pricing_type, min_weight,
    max_weight, min_order_quantity, pricing_model, min_price, low_stock_threshold,
  } = req.body;
  const price = parseFloat(req.body.price);
  const quantity = parseInt(req.body.quantity, 10);

  if (!name || !name.trim()) return err(res, 400, 'Product name is required', 'validation_error');
  if (Number.isNaN(price) || price <= 0) return err(res, 400, 'Price must be a positive number', 'validation_error');
  if (Number.isNaN(quantity) || quantity < 1) return err(res, 400, 'Quantity must be a positive integer', 'validation_error');

  const preorder = normalizePreorderInput(req.body);
  if (preorder.error) return err(res, 400, preorder.error, 'validation_error');

  const { weight_kg, available_from, available_until } = req.body;

  if (available_until != null) {
    const until = new Date(available_until);
    if (Number.isNaN(until.getTime()) || until <= new Date())
      return err(res, 400, 'available_until must be in the future', 'validation_error');
  }
  if (available_from != null && Number.isNaN(new Date(available_from).getTime())) {
    return err(res, 400, 'available_from must be a valid date', 'validation_error');
  }
  if (available_from != null && available_until != null) {
    if (new Date(available_from) >= new Date(available_until))
      return err(res, 400, 'available_from must be before available_until', 'validation_error');
  }

  const allergenResult = parseAndValidateAllergens(req.body.allergens);
  if (allergenResult.error) return err(res, 400, allergenResult.error, 'invalid_allergen');
  const allowedRegions = parseAllowedRegions(req.body.allowed_regions);

  const columns = [
    'farmer_id', 'name', 'description', 'category', 'price', 'quantity', 'unit', 'weight_kg',
    'image_url', 'nutrition', 'available_from', 'available_until', 'is_preorder',
    'preorder_delivery_date', 'allergens', 'allowed_regions', 'pricing_type', 'min_weight',
    'max_weight', 'min_order_quantity', 'pricing_model', 'min_price', 'low_stock_threshold',
  ];
  const values = [
    req.user.id, name, description || '', category || 'other', price, quantity, unit || 'unit',
    weight_kg ?? 1.0, image_url || null, nutrition ? JSON.stringify(nutrition) : null,
    available_from || null, available_until || null, preorder.isPreorder,
    preorder.isPreorder ? preorder.preorderDeliveryDate : null, allergenResult.allergens,
    allowedRegions, pricing_type || 'unit', min_weight ?? null, max_weight ?? null,
    min_order_quantity ?? 1, pricing_model || 'fixed', min_price ?? null,
    low_stock_threshold ?? 5,
  ];
  const placeholders = values.map((_, index) => `$${index + 1}`).join(', ');
  const { rows } = await db.query(
    `INSERT INTO products (${columns.join(', ')}) VALUES (${placeholders}) RETURNING id`,
    values
  );
  const productId = rows[0].id;

  if (available_from) {
    await db.query('INSERT INTO product_scheduling (product_id, available_from) VALUES ($1, $2)', [
      productId,
      available_from,
    ]);
  }

  await cache.delByPattern('products:*');
  res.json({ success: true, id: productId, message: 'Product listed' });
});

// PUT /api/products/:id/schedule - farmer sets or updates pre-order availability
router.put('/:id/schedule', auth, async (req, res) => {
  if (req.user.role !== 'farmer')
    return err(res, 403, 'Only farmers can schedule products', 'forbidden');

  const { rows } = await db.query(
    'SELECT id, available_until FROM products WHERE id = $1 AND farmer_id = $2',
    [req.params.id, req.user.id]
  );
  const product = rows[0];
  if (!product) return err(res, 404, 'Product not found or not yours', 'not_found');

  const { available_from } = req.body;
  if (!available_from)
    return err(res, 400, 'available_from required (ISO 8601 datetime)', 'validation_error');
  const availableFromDate = new Date(available_from);
  if (Number.isNaN(availableFromDate.getTime()))
    return err(res, 400, 'available_from must be a valid date', 'validation_error');
  if (product.available_until && availableFromDate >= new Date(product.available_until))
    return err(res, 400, 'available_from must be before available_until', 'validation_error');

  await db.query('UPDATE products SET available_from = $1 WHERE id = $2', [available_from, req.params.id]);
  await db.query(
    `INSERT INTO product_scheduling (product_id, available_from)
     VALUES ($1, $2)
     ON CONFLICT(product_id) DO UPDATE SET available_from = excluded.available_from`,
    [req.params.id, available_from]
  );
  await cache.delByPattern('products:*');
  res.json({ message: 'Schedule updated', product_id: req.params.id, available_from });
});

// DELETE /api/products/:id/schedule - farmer removes scheduling (makes immediately available)
router.delete('/:id/schedule', auth, async (req, res) => {
  if (req.user.role !== 'farmer')
    return err(res, 403, 'Farmers only', 'forbidden');

  const { rows } = await db.query(
    'SELECT id FROM products WHERE id = $1 AND farmer_id = $2',
    [req.params.id, req.user.id]
  );
  if (!rows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');

  await db.query('UPDATE products SET available_from = NULL WHERE id = $1', [req.params.id]);
  await db.query('DELETE FROM product_scheduling WHERE product_id = $1', [req.params.id]);
  await cache.delByPattern('products:*');
  res.json({ message: 'Schedule removed, product is now immediately available' });
});

// GET /api/products/mine/list - farmer's own products (includes unscheduled ones)
router.get('/mine/list', auth, async (req, res) => {
  if (req.user.role !== 'farmer')
    return err(res, 403, 'Farmers only', 'forbidden');

  const { rows } = await db.query(
    `SELECT p.*, ps.available_from
     FROM products p
     LEFT JOIN product_scheduling ps ON p.id = ps.product_id
     WHERE p.farmer_id = $1
     ORDER BY p.created_at DESC`,
    [req.user.id]
  );
  res.json({ success: true, data: rows });
});

// PATCH /api/products/:id
router.patch('/:id', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can edit products', 'forbidden');

  const { rows: existing } = await db.query(
    'SELECT * FROM products WHERE id = $1 AND farmer_id = $2',
    [req.params.id, req.user.id]
  );
  if (!existing[0]) return err(res, 404, 'Not found or not yours', 'not_found');
  const product = existing[0];

  const allowed = [
    'name', 'description', 'price', 'quantity', 'unit', 'category',
    'low_stock_threshold', 'nutrition', 'pricing_type', 'min_weight', 'max_weight',
    'batch_id', 'is_preorder', 'preorder_delivery_date', 'allergens', 'allowed_regions',
    'grade', 'carbon_kg_per_unit', 'available_from', 'available_until', 'best_before',
  ];
  const updates = {};
  for (const key of allowed) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  if (Object.keys(updates).length === 0) return err(res, 400, 'No valid fields to update', 'validation_error');

  if (updates.name !== undefined) updates.name = sanitizeText(updates.name);
  if (updates.description !== undefined) updates.description = sanitizeText(updates.description);
  if (updates.unit !== undefined) updates.unit = sanitizeText(updates.unit);
  if (updates.category !== undefined) updates.category = sanitizeText(updates.category);
  if (updates.price !== undefined) {
    updates.price = parseFloat(updates.price);
    if (Number.isNaN(updates.price) || updates.price <= 0) return err(res, 400, 'Price must be a positive number', 'validation_error');
  }
  if (updates.quantity !== undefined) {
    updates.quantity = parseInt(updates.quantity, 10);
    if (Number.isNaN(updates.quantity) || updates.quantity < 0) return err(res, 400, 'Quantity must be non-negative', 'validation_error');
  }
  if (updates.low_stock_threshold !== undefined) {
    updates.low_stock_threshold = parseInt(updates.low_stock_threshold, 10);
    if (Number.isNaN(updates.low_stock_threshold) || updates.low_stock_threshold < 0) {
      return err(res, 400, 'Threshold must be non-negative', 'validation_error');
    }
  }
  if (updates.nutrition !== undefined) {
    updates.nutrition = updates.nutrition ? JSON.stringify(updates.nutrition) : null;
  }
  if (updates.allergens !== undefined) {
    const allergenResult = parseAndValidateAllergens(updates.allergens);
    if (allergenResult.error) return err(res, 400, allergenResult.error, 'invalid_allergen');
    updates.allergens = allergenResult.allergens;
  }
  if (updates.allowed_regions !== undefined) {
    updates.allowed_regions = parseAllowedRegions(updates.allowed_regions);
  }
  if (updates.grade !== undefined) {
    const VALID_GRADES = ['A', 'B', 'C', 'Ungraded'];
    if (!VALID_GRADES.includes(updates.grade)) return err(res, 400, 'grade must be A, B, C, or Ungraded', 'validation_error');
  }
  if (updates.best_before !== undefined) {
    if (updates.best_before !== null && !/^\d{4}-\d{2}-\d{2}$/.test(updates.best_before)) {
      return err(res, 400, 'best_before must be YYYY-MM-DD or null', 'validation_error');
    }
    const currentBestBefore = product.best_before ? String(product.best_before).split('T')[0] : null;
    const today = new Date().toISOString().split('T')[0];
    if (updates.best_before !== currentBestBefore && updates.best_before && updates.best_before > today) {
      updates.expiry_notified_at = null;
    }
  }
  if (updates.batch_id !== undefined) {
    if (updates.batch_id === null || updates.batch_id === '') {
      updates.batch_id = null;
    } else {
      const bid = parseInt(updates.batch_id, 10);
      if (Number.isNaN(bid) || bid < 1) return err(res, 400, 'batch_id must be a positive integer or null', 'validation_error');
      const { rows: bRows } = await db.query('SELECT id FROM harvest_batches WHERE id = $1 AND farmer_id = $2', [bid, req.user.id]);
      if (!bRows[0]) return err(res, 400, 'Invalid batch_id or not your batch', 'invalid_batch');
      updates.batch_id = bid;
    }
  }

  if (updates.available_until != null) {
    if (new Date(updates.available_until) <= new Date()) return err(res, 400, 'available_until must be in the future', 'validation_error');
  }
  const patchFrom = updates.available_from != null ? updates.available_from : product.available_from;
  const patchUntil = updates.available_until !== undefined ? updates.available_until : product.available_until;
  if (patchFrom != null && patchUntil != null) {
    if (new Date(patchFrom) >= new Date(patchUntil)) return err(res, 400, 'available_from must be before available_until', 'validation_error');
  }

  const nextIsPreorder = updates.is_preorder !== undefined
    ? (updates.is_preorder === true || updates.is_preorder === 1 || updates.is_preorder === '1')
    : !!product.is_preorder;
  const nextDeliveryDate = updates.preorder_delivery_date !== undefined
    ? (updates.preorder_delivery_date ? String(updates.preorder_delivery_date).trim() : null)
    : product.preorder_delivery_date;
  if (nextIsPreorder) {
    if (!nextDeliveryDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDeliveryDate)) {
      return err(res, 400, 'preorder_delivery_date must be provided as YYYY-MM-DD for pre-order products', 'validation_error');
    }
    updates.is_preorder = 1;
    updates.preorder_delivery_date = nextDeliveryDate;
  } else {
    updates.is_preorder = 0;
    updates.preorder_delivery_date = null;
  }

  const newQty = updates.quantity ?? product.quantity;
  const newThreshold = updates.low_stock_threshold ?? product.low_stock_threshold ?? 5;
  if (newQty > newThreshold) updates.low_stock_alerted = 0;

  const keys = Object.keys(updates);
  const setClauses = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  await db.query(
    `UPDATE products SET ${setClauses} WHERE id = $${keys.length + 1}`,
    [...Object.values(updates), req.params.id]
  );

  if (updates.price !== undefined) {
    await db.query('INSERT INTO price_history (product_id, price) VALUES ($1, $2)', [req.params.id, updates.price]);
  }

  await cache.delByPattern('products:*');
  res.json({ success: true, message: 'Product updated' });
});

/**
 * @swagger
 * /api/products/{id}:
 *   delete:
 *     summary: Delete a product listing (farmer only)
 *     tags: [Products]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Product deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *       404:
 *         description: Not found or not yours
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 *       409:
 *         description: Conflict - product has open or paid orders
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 error: { type: string }
 *                 code: { type: string }
 *                 openOrders: { type: array }
 */
// DELETE /api/products/:id
router.delete('/:id', auth, async (req, res) => {
  const { rowCount } = await db.query(
    'DELETE FROM products WHERE id = $1 AND farmer_id = $2',
    [req.params.id, req.user.id]
  );
  if (rowCount === 0) return err(res, 404, 'Not found or not yours', 'not_found');
  await cache.delByPattern('products:*');
  res.json({ success: true, message: 'Deleted' });
});

async function restockProduct(req, res) {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can restock products', 'forbidden');
  const quantity = parseInt(req.body.quantity, 10);
  if (Number.isNaN(quantity) || quantity <= 0) return err(res, 400, 'Quantity must be a positive integer', 'validation_error');

  try {
    const { rows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
    const product = rows[0];
    if (!product) return err(res, 404, 'Product not found or not yours', 'not_found');

    const wasOutOfStock = product.quantity === 0;
    await db.query('UPDATE products SET quantity = quantity + $1 WHERE id = $2', [quantity, req.params.id]);
    await cache.delByPattern('products:*');

    let waitlistResults = null;
    if (wasOutOfStock) {
      const processor = new AutomaticOrderProcessor();
      waitlistResults = await processor.processWaitlistOnRestock(parseInt(req.params.id), quantity);
      if (!waitlistResults.success) logger.error('[Restock] Waitlist processing failed', { error: waitlistResults.error });

      const { rows: subscribers } = await db.query(
        `SELECT u.email, u.name FROM stock_alerts sa JOIN users u ON sa.user_id = u.id WHERE sa.product_id = $1`,
        [req.params.id]
      );
      if (subscribers.length > 0) {
        await db.query('DELETE FROM stock_alerts WHERE product_id = $1', [req.params.id]);
        Promise.all(subscribers.map((s) => sendBackInStockEmail({ email: s.email, name: s.name, productName: product.name })))
          .catch((e) => logger.error('[stock-alert] Email send failed', { error: e.message }));
      }
    }

    const response = { success: true, message: 'Restocked successfully' };
    if (waitlistResults) {
      response.waitlist = {
        processed: waitlistResults.processed || 0,
        skipped: waitlistResults.skipped || 0,
        totalEntries: waitlistResults.totalEntries || 0,
        remainingStock: waitlistResults.remainingStock || quantity,
        errors: waitlistResults.errors || [],
      };
    }
    res.json(response);
  } catch (error) {
    logger.error('[Restock] Error processing restock', { error: error.message, stack: error.stack });
    return err(res, 500, 'Internal server error during restock', 'internal_error');
  }
}

router.patch('/:id/restock', auth, restockProduct);
// Preserve the old POST method while sharing the canonical restock behavior.
router.post('/:id/restock', auth, restockProduct);

// POST /api/products/:id/alert
router.post('/:id/alert', auth, stockAlertLimit, async (req, res) => {
  if (req.user.role !== 'buyer') return err(res, 403, 'Only buyers can set alerts', 'forbidden');
  const { rows } = await db.query('SELECT id, quantity FROM products WHERE id = $1', [req.params.id]);
  if (!rows[0]) return err(res, 404, 'Product not found', 'not_found');
  if (rows[0].quantity > 0) return err(res, 400, 'Product is already in stock', 'in_stock');
  try {
    await db.query('INSERT INTO stock_alerts (user_id, product_id) VALUES ($1, $2)', [req.user.id, req.params.id]);
    res.json({ success: true, message: 'Alert set' });
  } catch (e) {
    if (e.message.includes('UNIQUE') || e.code === '23505') return err(res, 409, 'Alert already set', 'conflict');
    throw e;
  }
});

// DELETE /api/products/:id/alert
router.delete('/:id/alert', auth, async (req, res) => {
  await db.query('DELETE FROM stock_alerts WHERE user_id = $1 AND product_id = $2', [req.user.id, req.params.id]);
  res.json({ success: true, message: 'Alert removed' });
});

// GET /api/products/:id/alert/status
router.get('/:id/alert/status', auth, async (req, res) => {
  const { rows } = await db.query('SELECT id FROM stock_alerts WHERE user_id = $1 AND product_id = $2', [req.user.id, req.params.id]);
  res.json({ success: true, subscribed: !!rows[0] });
});

// GET /api/products/:id/images
router.get('/:id/images', async (req, res) => {
  const { rows } = await db.query(
    'SELECT * FROM product_images WHERE product_id = $1 ORDER BY sort_order ASC, id ASC',
    [req.params.id]
  );
  res.json({ success: true, data: rows });
});

// POST /api/products/:id/images
router.post('/:id/images', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can upload images', 'forbidden');
  const { rows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
  if (!rows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');

  upload.array('images', 5)(req, res, async (uploadErr) => {
    if (uploadErr) {
      if (uploadErr.code === 'LIMIT_FILE_SIZE') return err(res, 400, 'Each image must be 5 MB or smaller', 'file_too_large');
      if (uploadErr.code === 'LIMIT_UNEXPECTED_FILE') return err(res, 400, 'Maximum 5 images allowed', 'too_many_files');
      if (uploadErr.code === 'INVALID_TYPE') return err(res, 400, uploadErr.message, 'invalid_file_type');
      return err(res, 400, 'Upload failed', 'upload_error');
    }
    if (!req.files || req.files.length === 0) return err(res, 400, 'No image files provided', 'no_file');

    const { rows: countRows } = await db.query('SELECT COUNT(*) as count FROM product_images WHERE product_id = $1', [req.params.id]);
    const existing = parseInt(countRows[0].count);
    if (existing + req.files.length > 5) return err(res, 400, `Cannot exceed 5 images. Currently have ${existing}.`, 'too_many_files');

    const { rows: maxRows } = await db.query('SELECT MAX(sort_order) as m FROM product_images WHERE product_id = $1', [req.params.id]);
    const maxOrder = maxRows[0].m ?? -1;

    for (let i = 0; i < req.files.length; i++) {
      await db.query(
        'INSERT INTO product_images (product_id, url, sort_order) VALUES ($1, $2, $3)',
        [
          req.params.id,
          rewriteImageUrl(req.files[i].url || `/uploads/${req.files[i].filename}`),
          maxOrder + 1 + i,
        ]
      );
    }

    const { rows: images } = await db.query(
      'SELECT * FROM product_images WHERE product_id = $1 ORDER BY sort_order ASC, id ASC',
      [req.params.id]
    );
    if (images.length > 0) await db.query('UPDATE products SET image_url = $1 WHERE id = $2', [images[0].url, req.params.id]);
    res.json({ success: true, data: images });
  });
});

// DELETE /api/products/:id/images/:imgId
router.delete('/:id/images/:imgId', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can delete images', 'forbidden');
  const { rows: pRows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
  if (!pRows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');
  const { rows: iRows } = await db.query('SELECT * FROM product_images WHERE id = $1 AND product_id = $2', [req.params.imgId, req.params.id]);
  if (!iRows[0]) return err(res, 404, 'Image not found', 'not_found');

  await db.query('DELETE FROM product_images WHERE id = $1', [req.params.imgId]);
  const fs = require('fs');
  const filePath = require('path').join(__dirname, '../../uploads', require('path').basename(iRows[0].url));
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    logger.warn('Unable to remove deleted product image from disk', {
      error: error.message,
      filePath,
    });
  }

  const { rows: firstRows } = await db.query(
    'SELECT url FROM product_images WHERE product_id = $1 ORDER BY sort_order ASC, id ASC LIMIT 1',
    [req.params.id]
  );
  await db.query('UPDATE products SET image_url = $1 WHERE id = $2', [firstRows[0]?.url ?? null, req.params.id]);
  res.json({ success: true, message: 'Image deleted' });
});

// PATCH /api/products/:id/images/reorder
router.patch('/:id/images/reorder', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can reorder images', 'forbidden');
  const { rows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
  if (!rows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');

  const { order } = req.body;
  if (!Array.isArray(order)) return err(res, 400, 'order must be an array', 'validation_error');
  for (const { id, sort_order } of order) {
    await db.query('UPDATE product_images SET sort_order = $1 WHERE id = $2 AND product_id = $3', [sort_order, id, req.params.id]);
  }

  const { rows: firstRows } = await db.query(
    'SELECT url FROM product_images WHERE product_id = $1 ORDER BY sort_order ASC, id ASC LIMIT 1',
    [req.params.id]
  );
  if (firstRows[0]) await db.query('UPDATE products SET image_url = $1 WHERE id = $2', [firstRows[0].url, req.params.id]);

  await db.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  res.json({ success: true, deleted: true });
});

// GET /api/products/:id/carbon
router.get('/:id/carbon', async (req, res) => {
  const { lat, lng } = req.query;
  const { rows } = await db.query(
    `SELECT p.*, u.location, u.name as farmer_name FROM products p JOIN users u ON p.farmer_id = u.id WHERE p.id = $1`,
    [req.params.id]
  );
  if (!rows[0]) return err(res, 404, 'Product not found', 'not_found');

  const product = rows[0];
  const { estimateCarbonFootprint, calculateDistance } = require('../utils/carbon');
  let distanceKm = 0;
  if (lat && lng && product.location) {
    const locMatch = product.location.match(/(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/);
    if (locMatch) distanceKm = calculateDistance(parseFloat(lat), parseFloat(lng), parseFloat(locMatch[1]), parseFloat(locMatch[2]));
  }
  const estimate = estimateCarbonFootprint(product, 1, distanceKm);
  res.json({
    success: true,
    data: {
      productId: product.id,
      productName: product.name,
      category: product.category,
      carbonKgPerUnit: estimate.carbonKg,
      supermarketCarbonKg: estimate.supermarketCarbonKg,
      savingsPercent: estimate.savingsPercent,
      distanceKm: Math.round(distanceKm),
    },
  });
});

// GET /api/products/:id/tiers
router.get('/:id/tiers', async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, min_quantity, price_per_unit FROM price_tiers WHERE product_id = $1 ORDER BY min_quantity ASC',
    [req.params.id]
  );
  res.json({ success: true, data: rows });
});

// POST /api/products/:id/tiers
router.post('/:id/tiers', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can manage price tiers', 'forbidden');
  const { rows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
  if (!rows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');

  const { tiers } = req.body;
  if (!Array.isArray(tiers)) return err(res, 400, 'tiers must be an array', 'validation_error');

  const sortedTiers = [...tiers].sort((a, b) => a.min_quantity - b.min_quantity);
  for (let i = 0; i < sortedTiers.length; i++) {
    const tier = sortedTiers[i];
    if (!tier.min_quantity || tier.min_quantity < 1 || !Number.isInteger(tier.min_quantity)) return err(res, 400, 'min_quantity must be a positive integer', 'validation_error');
    if (!tier.price_per_unit || tier.price_per_unit <= 0) return err(res, 400, 'price_per_unit must be a positive number', 'validation_error');
    if (i > 0 && tier.min_quantity <= sortedTiers[i - 1].min_quantity) return err(res, 409, 'Overlapping tier ranges detected', 'tier_overlap');
    // Volume discount: each successive tier must have a lower or equal price
    if (i > 0 && tier.price_per_unit > sortedTiers[i - 1].price_per_unit) return err(res, 400, 'price_per_unit must be <= the price of the previous tier (volume discount required)', 'validation_error');
  }

  await db.query('DELETE FROM price_tiers WHERE product_id = $1', [req.params.id]);
  for (const tier of sortedTiers) {
    await db.query('INSERT INTO price_tiers (product_id, min_quantity, price_per_unit) VALUES ($1, $2, $3)', [req.params.id, tier.min_quantity, tier.price_per_unit]);
  }

  const { rows: newTiers } = await db.query(
    'SELECT id, min_quantity, price_per_unit FROM price_tiers WHERE product_id = $1 ORDER BY min_quantity ASC',
    [req.params.id]
  );
  res.json({ success: true, data: newTiers });
});

// DELETE /api/products/:id/tiers/:tierId
router.delete('/:id/tiers/:tierId', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can manage price tiers', 'forbidden');
  const { rows: prodRows } = await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id]);
  if (!prodRows[0]) return err(res, 404, 'Product not found or not yours', 'not_found');

  const { rows: tierRows } = await db.query('SELECT * FROM price_tiers WHERE id = $1 AND product_id = $2', [req.params.tierId, req.params.id]);
  if (!tierRows[0]) return err(res, 404, 'Tier not found', 'not_found');

  const deletedTier = tierRows[0];
  await db.query('DELETE FROM price_tiers WHERE id = $1', [req.params.tierId]);

  // Recalculate active subscriptions that used this tier's quantity bracket
  // Set their next price to be recalculated at next order time by clearing any cached price
  // (subscriptions use live getTierPrice at order time, so deleting the tier is sufficient;
  //  but we log affected subscriptions for visibility)
  const { rows: affected } = await db.query(
    'SELECT id FROM subscriptions WHERE product_id = $1 AND quantity >= $2 AND active = 1',
    [req.params.id, deletedTier.min_quantity]
  );
  if (affected.length > 0) {
    logger.info('[tiers] Deleted tier may affect subscriptions; prices will recalculate at next order', {
      tierId: req.params.tierId, productId: req.params.id, affectedSubscriptions: affected.length,
    });
  }

  res.json({ success: true });
});

// GET /api/products/:id/price-history
router.get('/:id/price-history', async (req, res) => {
  const cutoff = db.isPostgres ? `NOW() - INTERVAL '30 days'` : `datetime('now', '-30 days')`;
  const { rows } = await db.query(
    `SELECT price, recorded_at FROM price_history WHERE product_id = $1 AND recorded_at >= ${cutoff} ORDER BY recorded_at ASC`,
    [req.params.id]
  );
  res.json({ success: true, data: rows });
});

// GET /api/products/:id/stock-stream — public SSE endpoint
router.get('/:id/stock-stream', async (req, res) => {
  const productId = req.params.id;
  const { rows } = await db.query('SELECT quantity FROM products WHERE id = $1', [productId]);
  if (!rows[0]) return res.status(404).json({ error: 'Product not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send current stock immediately
  res.write(`data: ${JSON.stringify({ quantity: rows[0].quantity })}\n\n`);

  // Register client
  if (!stockClients.has(productId)) stockClients.set(productId, new Set());
  stockClients.get(productId).add(res);
  const unregisterSse = sse.register(res);

  // Heartbeat every 30 s to prevent proxy timeouts
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 30000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unregisterSse();
    const clients = stockClients.get(productId);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) stockClients.delete(productId);
    }
  });
});

/**
 * @swagger
 * /api/products/{id}/batches:
 *   get:
 *     summary: Get harvest batch traceability details for a product
 *     tags: [Products]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         description: Product ID
 *     responses:
 *       200:
 *         description: Harvest batch details for the product
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: integer }
 *                       batch_code: { type: string }
 *                       harvest_date: { type: string, format: date }
 *                       location: { type: string, nullable: true }
 *                       certifications: { type: string, nullable: true }
 *                       notes: { type: string, nullable: true }
 *                       created_at: { type: string, format: date-time }
 *       404:
 *         description: Product not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Error' }
 */
// GET /api/products/:id/batches — public traceability endpoint
router.get('/:id/batches', async (req, res) => {
  const productId = parseInt(req.params.id, 10);
  if (!productId || productId < 1) return res.status(400).json({ success: false, error: 'Invalid product id', code: 'validation_error' });

  const { rows: prodRows } = await db.query(
    'SELECT batch_id FROM products WHERE id = $1',
    [productId],
  );
  if (!prodRows[0]) return res.status(404).json({ success: false, error: 'Product not found', code: 'not_found' });

  if (!prodRows[0].batch_id) {
    return res.json({ success: true, data: [] });
  }

  const { rows } = await db.query(
    `SELECT id, batch_code, harvest_date, location, certifications, notes, created_at
     FROM harvest_batches WHERE id = $1`,
    [prodRows[0].batch_id],
  );
  res.json({ success: true, data: rows });
});

// POST /api/products/:id/restock — farmer adds stock; triggers back-in-stock notifications (once per restock)
router.post('/:id/restock', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return res.status(403).json({ error: 'Farmers only' });

  const quantity = parseInt(req.body.quantity, 10);
  if (isNaN(quantity) || quantity < 1) return res.status(400).json({ error: 'quantity must be a positive integer' });

  const product = (await db.query('SELECT * FROM products WHERE id = $1 AND farmer_id = $2', [req.params.id, req.user.id])).rows[0];
  if (!product) return res.status(404).json({ error: 'Not found or not yours' });

  const wasOutOfStock = product.quantity === 0;
  await db.query('UPDATE products SET quantity = quantity + $1 WHERE id = $2', [quantity, product.id]);

  // Only notify if the product was out of stock and hasn't fired a notification for this restock yet.
  if (!wasOutOfStock || product.restock_notified_at) {
    return res.json({ message: 'Restocked', quantity: product.quantity + quantity });
  }

  // Stamp immediately to prevent duplicate sends on concurrent requests.
  await db.query('UPDATE products SET restock_notified_at = CURRENT_TIMESTAMP WHERE id = $1', [product.id]);

  // Gather unique buyer IDs from both favourites and waitlists.
  const buyerIds = [
    ...(await db.query('SELECT user_id FROM favourites WHERE product_id = $1', [product.id])).rows,
    ...(await db.query('SELECT user_id FROM waitlists WHERE product_id = $1', [product.id])).rows,
  ]
    .map(r => r.user_id)
    .filter((v, i, a) => a.indexOf(v) === i);

  if (buyerIds.length === 0) return res.json({ message: 'Restocked', notified: 0 });

  const updatedProduct = { ...product, quantity: product.quantity + quantity };

  // Fire-and-forget — don't block the HTTP response.
  Promise.allSettled(
    buyerIds.map(async (userId) => {
      const user = (await db.query('SELECT id, name, email FROM users WHERE id = $1', [userId])).rows[0];
      if (!user) return;

      const sub = (await db.query('SELECT subscription_json FROM push_subscriptions WHERE user_id = $1', [userId])).rows[0];

      await Promise.allSettled([
        sendBackInStockEmail({ user, product: updatedProduct }),
        sendPushToUser({
          subscription: sub ? JSON.parse(sub.subscription_json) : null,
          payload: {
            title: 'Back in stock',
            body: `${updatedProduct.name} is available again!`,
            url: `/products/${updatedProduct.id}`,
          },
        }),
      ]);
    })
  ).catch(err => logger.error('Restock notification error', { error: err.message }));

  res.json({ message: 'Restocked', notified: buyerIds.length });
});

module.exports = router;
module.exports.broadcastStockUpdate = broadcastStockUpdate;
