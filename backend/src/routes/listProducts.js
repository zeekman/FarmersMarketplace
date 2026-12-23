const db = require('../db/schema');
const cache = require('../cache');
const { rewriteImageUrl } = require('../utils/cdn');
const { productSearch, snippetToHtml } = require('../db/dialect');

const MAX_SEARCH_LENGTH = 200;

function normalizeSearchText(q) {
  if (typeof q !== 'string') return '';
  // PostgreSQL rejects NUL bytes in text parameters
  return q.replaceAll('\0', ' ').trim().slice(0, MAX_SEARCH_LENGTH);
}

// GET /api/products and GET /api/products/search — public browse with optional
// filters. `q` runs a full-text search; `lang` (en, sw, ar) sets its language.
async function listProducts(req, res) {
  const role = req.user?.role || 'public';
  const cacheKey = `products:${role}:${JSON.stringify(req.query)}`;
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
  conditions.push(`(p.available_from IS NULL OR p.available_from <= ${now})`);
  conditions.push(`(p.available_until IS NULL OR p.available_until >= ${now})`);
  if (category) { conditions.push(`c.slug = $${params.length + 1}`); params.push(category); }
  if (minPrice !== undefined) { const min = parseFloat(minPrice); if (!Number.isNaN(min)) { conditions.push(`p.price >= $${params.length + 1}`); params.push(min); } }
  if (maxPrice !== undefined) { const max = parseFloat(maxPrice); if (!Number.isNaN(max)) { conditions.push(`p.price <= $${params.length + 1}`); params.push(max); } }
  if (seller) { conditions.push(`u.name ${db.isPostgres ? 'ILIKE' : 'LIKE'} $${params.length + 1}`); params.push(`%${seller}%`); }
  if (grade) {
    const VALID_GRADES = ['A', 'B', 'C', 'Ungraded'];
    if (VALID_GRADES.includes(grade)) { conditions.push(`p.grade = $${params.length + 1}`); params.push(grade); }
  }

  let search = null;
  const searchText = normalizeSearchText(q);
  if (searchText) {
    search = productSearch(db.isPostgres, searchText, `$${params.length + 1}`, req.query.lang);
    conditions.push(search.condition);
    params.push(search.value);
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
    `SELECT COUNT(*) as count FROM products p JOIN users u ON p.farmer_id = u.id ${search?.join ?? ''} ${categoryJoin} ${where}`,
    params
  );
  const total = parseInt(countRows[0].count);

  const VALID_SORTS = { price_asc: 'p.price ASC', price_desc: 'p.price DESC', newest: 'p.created_at DESC', popular: 'order_count DESC', freshest: 'CASE WHEN p.best_before IS NULL THEN 1 ELSE 0 END, p.best_before ASC' };
  const sortKey = VALID_SORTS[req.query.sort] ? req.query.sort : 'newest';
  const orderBy = VALID_SORTS[sortKey];
  const popularJoin = sortKey === 'popular'
    ? `LEFT JOIN (SELECT product_id, COUNT(*) as order_count FROM orders WHERE status='paid' GROUP BY product_id) oc ON oc.product_id = p.id`
    : '';
  const popularSelect = sortKey === 'popular' ? ', COALESCE(oc.order_count, 0) as order_count' : '';

  // Search results are always ordered by relevance. Ranking and pagination happen
  // in a subquery so snippets and ratings are only computed for the returned page.
  const searchSql = search && `
    WITH page AS (
      SELECT p.id, ${search.score} AS score${search.pageSnippet}
      FROM products p
      JOIN users u ON p.farmer_id = u.id
      ${search.join}
      ${categoryJoin}
      ${where}
      ORDER BY score, p.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    )
    SELECT p.*, u.name as farmer_name, u.latitude as farmer_lat, u.longitude as farmer_lng, u.farm_address as farmer_farm_address,
           (SELECT ROUND(AVG(r.rating)${db.isPostgres ? '::numeric' : ''}, 1) FROM reviews r
            WHERE r.product_id = p.id AND r.status = 'approved') as avg_rating,
           (SELECT COUNT(*) FROM reviews r
            WHERE r.product_id = p.id AND r.status = 'approved') as review_count,
           ${search.snippet} as highlight
    FROM page
    JOIN products p ON p.id = page.id
    JOIN users u ON p.farmer_id = u.id
    ORDER BY page.score, p.id DESC`;

  const { rows: products } = await db.query(
    searchSql || `SELECT p.*, u.name as farmer_name, u.latitude as farmer_lat, u.longitude as farmer_lng, u.farm_address as farmer_farm_address,
            ROUND(AVG(r.rating)${db.isPostgres ? '::numeric' : ''}, 1) as avg_rating,
            COUNT(r.id) as review_count${popularSelect}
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

  // Rewrite local upload paths to CDN in production
  const productsWithImages = products.map((p) => ({
    ...p,
    image_url: rewriteImageUrl(p.image_url),
    farmer_avatar: rewriteImageUrl(p.farmer_avatar),
    ...(search && { highlight: snippetToHtml(p.highlight) }),
  }));

  const payload = { success: true, data: productsWithImages, total, page, limit, totalPages: Math.ceil(total / limit) };
  if (role !== 'farmer') {
    payload.data = payload.data.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'low_stock_threshold'))
    );
  }
  await cache.set(cacheKey, payload, 60);
  res.json(payload);
}

module.exports = listProducts;
