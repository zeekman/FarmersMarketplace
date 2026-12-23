'use strict';

const { Pool } = require('pg');

const DEFAULT_POOL_MAX = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 30000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10000;
const DEFAULT_SLOW_QUERY_MS = 500;

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const poolConfig = {
  max: parsePositiveInt(process.env.PG_POOL_MAX, DEFAULT_POOL_MAX),
  idleTimeoutMillis: parsePositiveInt(process.env.PG_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS),
  statement_timeout: parsePositiveInt(process.env.PG_STATEMENT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS),
};

const SLOW_QUERY_MS = parsePositiveInt(process.env.SLOW_QUERY_MS, DEFAULT_SLOW_QUERY_MS);

const pool = new Pool({
  ...poolConfig,
  connectionString: process.env.DATABASE_URL,
});

// Normalize SQL into a fingerprint: strip literals, collapse whitespace, lowercase keywords.
function fingerprint(sql) {
  if (typeof sql !== 'string') return '';
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^'\\]|\\.)*'/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// Wrap pool.query to enforce per-query statement timeout override and slow-query logging.
const originalQuery = pool.query.bind(pool);

pool.query = function query(text, params, callback) {
  let sql = text;
  let values = params;
  let cb = callback;
  let options = {};

  if (typeof text === 'object' && text !== null) {
    sql = text.text;
    values = text.values;
    options = text;
  }

  if (typeof params === 'function') {
    cb = params;
    values = undefined;
  }

  const statementTimeout = options.statementTimeout || poolConfig.statement_timeout;
  const start = Date.now();

  const run = async () => {
    const client = await pool.connect();
    try {
      if (statementTimeout) {
        await client.query(`SET LOCAL statement_timeout = ${Number(statementTimeout)}`);
      }
      return await client.query(sql, values);
    } finally {
      client.release();
    }
  };

  const promise = run().then((result) => {
    const duration = Date.now() - start;
    if (duration >= SLOW_QUERY_MS) {
      // Log only the normalized fingerprint, never parameters.
      console.warn(`[slow-query] ${duration}ms ${fingerprint(sql)}`);
    }
    return result;
  });

  if (typeof cb === 'function') {
    promise.then((res) => cb(null, res), (err) => cb(err));
    return undefined;
  }
  return promise;
};

function getPoolStats() {
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  };
}

async function drainPool() {
  await pool.end();
}

module.exports = {
  pool,
  query: pool.query,
  getPoolStats,
  drainPool,
  fingerprint,
  poolConfig,
  SLOW_QUERY_MS,
};
