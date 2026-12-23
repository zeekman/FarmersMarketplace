const cache = require('../src/cache');

const LISTING_TTL = 30; // seconds
const CATEGORY_TTL = 600; // 10 minutes
const ANALYTICS_TTL = 300; // 5 minutes

function listingKey(params = {}) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return `products:list:${sorted}`;
}

function categoryKey(params = {}) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return `categories:list:${sorted}`;
}

function analyticsKey(params = {}) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return `analytics:agg:${sorted}`;
}

async function invalidateProductCaches() {
  if (typeof cache.delByPrefix === 'function') {
    await cache.delByPrefix('products:');
    await cache.delByPrefix('categories:');
    await cache.delByPrefix('analytics:');
  } else if (typeof cache.clear === 'function') {
    await cache.clear();
  }
}

async function getCachedListing(params, fetcher) {
  const key = listingKey(params);
  const cached = await cache.get(key);
  if (cached !== undefined && cached !== null) return cached;
  const value = await fetcher();
  await cache.set(key, value, LISTING_TTL);
  return value;
}

async function getCachedCategories(params, fetcher) {
  const key = categoryKey(params);
  const cached = await cache.get(key);
  if (cached !== undefined && cached !== null) return cached;
  const value = await fetcher();
  await cache.set(key, value, CATEGORY_TTL);
  return value;
}

async function getCachedAnalytics(params, fetcher) {
  const key = analyticsKey(params);
  const cached = await cache.get(key);
  if (cached !== undefined && cached !== null) return cached;
  const value = await fetcher();
  await cache.set(key, value, ANALYTICS_TTL);
  return value;
}

module.exports = {
  listingKey,
  categoryKey,
  analyticsKey,
  invalidateProductCaches,
  getCachedListing,
  getCachedCategories,
  getCachedAnalytics,
  LISTING_TTL,
  CATEGORY_TTL,
  ANALYTICS_TTL,
};
