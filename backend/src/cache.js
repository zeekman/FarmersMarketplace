// cache.js — optional Redis caching layer with in-memory LRU fallback
// Uses Redis when REDIS_URL is configured and available; otherwise falls back
// to a bounded in-memory LRU cache so caching still works in single-process
// deployments and tests.
// Requires: npm install ioredis
const logger = require('./logger');

let client = null;

if (process.env.REDIS_URL) {
  try {
    const Redis = require('ioredis');
    client = new Redis(process.env.REDIS_URL, { lazyConnect: true, enableOfflineQueue: false });
    // Keep the client instance on error and let ioredis reconnect automatically.
    // Nulling the client here would permanently disable caching for the life of
    // the process after a single transient error (restart, blip, failover).
    client.on('error', (err) => {
      logCacheError('Redis error', err);
    });
    // lazyConnect: true means we must explicitly connect; ioredis will then
    // apply its built-in reconnect strategy on subsequent failures.
    client.connect().catch((err) => {
      logCacheError('Redis initial connect failed', err);
    });
  } catch {
    logger.debug('[cache] ioredis not available — using in-memory cache');
  }
}

// Rate-limited warn logging so repeated failures don't spam production logs.
const ERROR_LOG_INTERVAL_MS = 30000;
let lastErrorLogAt = 0;

function logCacheError(message, err) {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorLogAt = now;
  logger.warn(`[cache] ${message}`, { error: err && err.message });
}

function isReady() {
  return !!client && client.status === 'ready';
}

// ---------------------------------------------------------------------------
// In-memory LRU fallback (used when Redis is not configured or not ready).
// Map preserves insertion order; we re-insert on access to mark as recently
// used and evict the oldest entry once the size limit is exceeded.
// ---------------------------------------------------------------------------
const MEMORY_MAX_ENTRIES = 1000;
const memory = new Map();

function memoryGet(key) {
  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  // Refresh recency.
  memory.delete(key);
  memory.set(key, entry);
  return entry.value;
}

function memorySet(key, value, ttlSeconds) {
  if (memory.has(key)) memory.delete(key);
  memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  while (memory.size > MEMORY_MAX_ENTRIES) {
    const oldestKey = memory.keys().next().value;
    memory.delete(oldestKey);
  }
}

function memoryDel(...keys) {
  for (const key of keys) memory.delete(key);
}

function memoryDelByPattern(pattern) {
  const regex = new RegExp('^' + pattern.split('*').map(escapeRegex).join('.*') + '$');
  for (const key of [...memory.keys()]) {
    if (regex.test(key)) memory.delete(key);
  }
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Hit-ratio metric (feeds #1872 metrics).
// ---------------------------------------------------------------------------
const stats = { hits: 0, misses: 0 };

function recordHit() {
  stats.hits += 1;
}

function recordMiss() {
  stats.misses += 1;
}

function getStats() {
  const total = stats.hits + stats.misses;
  return {
    hits: stats.hits,
    misses: stats.misses,
    hitRatio: total === 0 ? 0 : stats.hits / total,
  };
}

async function get(key) {
  if (isReady()) {
    try {
      const val = await client.get(key);
      if (val) {
        logger.debug('[cache] HIT', { key });
        recordHit();
        return JSON.parse(val);
      }
      recordMiss();
      return null;
    } catch (err) {
      logCacheError('get error', err);
    }
  }
  const memVal = memoryGet(key);
  if (memVal !== null) {
    recordHit();
    return memVal;
  }
  recordMiss();
  return null;
}

async function set(key, value, ttlSeconds) {
  if (isReady()) {
    try {
      await client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
      return;
    } catch (err) {
      logCacheError('set error', err);
    }
  }
  memorySet(key, value, ttlSeconds);
}

async function del(...keys) {
  if (isReady()) {
    try {
      await client.del(...keys);
    } catch (err) {
      logCacheError('del error', err);
    }
  }
  memoryDel(...keys);
}

async function acquireLock(key, owner, ttlMs) {
  if (!isReady()) return null;
  try {
    return (await client.set(key, owner, 'PX', ttlMs, 'NX')) === 'OK';
  } catch (err) {
    logCacheError('lock acquire error', err);
    return false;
  }
}

async function releaseLock(key, owner) {
  if (!isReady()) return null;
  try {
    const result = await client.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      key,
      owner
    );
    return result === 1;
  } catch (err) {
    logCacheError('lock release error', err);
    return false;
  }
}

async function delByPattern(pattern) {
  if (isReady()) {
    try {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = nextCursor;
        if (keys.length > 0) await client.del(...keys);
      } while (cursor !== '0');
    } catch (err) {
      logCacheError('delByPattern error', err);
    }
  }
  memoryDelByPattern(pattern);
}

// Single helper for product cache invalidation. All product mutations
// (create/PATCH/DELETE, restock, flash sales, images, tiers, order-driven
// stock changes) should route through this so buyers never see stale
// prices/stock for up to a minute.
async function invalidateProducts() {
  await delByPattern('products:*');
}

// Auth middleware caches each user's active/banned status for 30s. Deactivation,
// ban and deletion must call this so the change is enforced on the next request.
async function invalidateAuthStatus(userId) {
  await del(`auth:status:${userId}`);
}

async function close() {
  if (!client) return;
  try { await client.quit(); } catch { client.disconnect(); }
}

module.exports = {
  get,
  set,
  del,
  delByPattern,
  invalidateProducts,
  invalidateAuthStatus,
  acquireLock,
  releaseLock,
  isReady,
  getStats,
  close,
  client,
  close,
};
