const express = require('express');
const router = express.Router();
const { cache } = require('../src/cache');
const { getAnalytics } = require('../services/analyticsService');

const ANALYTICS_TTL = 5 * 60 * 1000; // 5 minutes

function buildCacheKey(req) {
  const params = new URLSearchParams();
  Object.keys(req.query)
    .sort()
    .forEach((key) => {
      const value = req.query[key];
      if (Array.isArray(value)) {
        value.forEach((v) => params.append(key, v));
      } else if (value !== undefined) {
        params.append(key, value);
      }
    });
  const qs = params.toString();
  return `analytics:${req.path}${qs ? `?${qs}` : ''}`;
}

function setPublicCacheHeaders(res, payload) {
  const body = JSON.stringify(payload);
  const etag = `W/"${Buffer.from(body).toString('base64').slice(0, 32)}"`;
  res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
  res.set('ETag', etag);
  return etag;
}

router.get('/', async (req, res, next) => {
  try {
    const key = buildCacheKey(req);
    const cached = await cache.get(key);

    if (cached) {
      const etag = setPublicCacheHeaders(res, cached);
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
      return res.json(cached);
    }

    const data = await getAnalytics(req.query);
    await cache.set(key, data, ANALYTICS_TTL);

    const etag = setPublicCacheHeaders(res, data);
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
