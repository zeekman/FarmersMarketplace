/**
 * Per-user limits on messages, reviews, disputes, stock alerts and bulk imports.
 *
 * Requests go through the real routers, so these tests also cover the wiring. Each
 * request is one its handler rejects cheaply (`status`), which shows the
 * limiter let it through.
 */

const LIMIT_ENV = [
  'RATE_LIMIT_MESSAGE_USER_MAX',
  'RATE_LIMIT_MESSAGE_USER_DAILY_MAX',
  'RATE_LIMIT_REVIEW_USER_MAX',
  'RATE_LIMIT_DISPUTE_USER_MAX',
  'RATE_LIMIT_ALERT_USER_MAX',
  'RATE_LIMIT_BULK_UPLOAD_USER_MAX',
  'RATE_LIMIT_BULK_PREVIEW_USER_MAX',
];
// jest.setup.js raises the limits for other suites; test the shipped defaults here.
LIMIT_ENV.forEach((name) => delete process.env[name]);

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

// No request here gets as far as a contract call.
jest.mock('../utils/stellar-contracts', () => ({ invokeEscrowContract: jest.fn() }));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Load the routers as a separate instance with its own in-memory counters. */
function loadInstance(env = {}) {
  const app = express();
  let cache;
  let db;
  Object.assign(process.env, env);
  jest.isolateModules(() => {
    cache = require('../cache');
    db = require('../db/schema');
    app.use(express.json());
    for (const base of ['/api', '/api/v1']) {
      app.use(`${base}/messages`, require('../routes/messages'));
      app.use(`${base}/reviews`, require('../routes/reviews'));
      app.use(`${base}/disputes`, require('../routes/disputes'));
      app.use(`${base}/orders`, require('../routes/orders'));
      app.use(`${base}/products/bulk`, require('../routes/bulkUpload'));
      app.use(`${base}/products/import`, require('../routes/productImport'));
      app.use(`${base}/products`, require('../routes/products'));
    }
  });
  Object.keys(env).forEach((name) => delete process.env[name]);

  return Object.assign(app, {
    // jest.setup.js resets every mock before each test.
    prepare(redis = null) {
      cache.get.mockResolvedValue(null);
      cache.isReady.mockReturnValue(!!redis);
      cache.client = redis;
      db.query.mockImplementation(async (sql) =>
        /SELECT active, banned_at FROM users/.test(sql)
          ? { rows: [{ active: 1, banned_at: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      );
    },
  });
}

const app = loadInstance();
const otherInstance = loadInstance();
const configured = loadInstance({
  ...Object.fromEntries(LIMIT_ENV.map((name) => [name, '2'])),
  RATE_LIMIT_MESSAGE_USER_DAILY_MAX: '3',
});

// Every test uses new users, so quotas never carry over between tests.
let user = 0;

function post(app, url, { id = user, role = 'buyer', body = {} } = {}) {
  const token = jwt.sign({ id, role }, process.env.JWT_SECRET);
  return request(app).post(url).set('Authorization', `Bearer ${token}`).send(body);
}

async function expectAllowed(app, times, url, options, status) {
  for (let i = 0; i < times; i++) {
    const res = await post(app, url, options);
    expect(res.status).toBe(status);
  }
}

async function expectLimited(app, url, options) {
  const res = await post(app, url, options);
  expect(res.status).toBe(429);
  expect(res.body.code).toBe('rate_limit_exceeded');
  expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
}

const CASES = [
  { name: 'messages', url: '/api/messages', max: 30, windowMs: MINUTE, status: 400, env: 'RATE_LIMIT_MESSAGE_USER_MAX' },
  { name: 'reviews', url: '/api/reviews', max: 10, windowMs: HOUR, status: 403, env: 'RATE_LIMIT_REVIEW_USER_MAX', body: { order_id: 1, rating: 5 } },
  { name: 'disputes', url: '/api/disputes', max: 5, windowMs: DAY, status: 404, env: 'RATE_LIMIT_DISPUTE_USER_MAX', body: { order_id: 1, reason: 'Produce arrived spoiled' } },
  { name: 'order disputes', url: '/api/orders/1/dispute', max: 5, windowMs: DAY, status: 403, env: 'RATE_LIMIT_DISPUTE_USER_MAX' },
  { name: 'stock alerts', url: '/api/products/1/alert', max: 50, windowMs: DAY, status: 404, env: 'RATE_LIMIT_ALERT_USER_MAX' },
  { name: 'bulk import', url: '/api/products/import', max: 5, windowMs: HOUR, status: 400, role: 'farmer', env: 'RATE_LIMIT_BULK_UPLOAD_USER_MAX' },
  { name: 'bulk upload (deprecated alias)', url: '/api/products/bulk', max: 5, windowMs: HOUR, status: 400, role: 'farmer', env: 'RATE_LIMIT_BULK_UPLOAD_USER_MAX' },
  { name: 'bulk import preview', url: '/api/products/import?dry_run=true', max: 30, windowMs: HOUR, status: 400, role: 'farmer', env: 'RATE_LIMIT_BULK_PREVIEW_USER_MAX' },
];

let now;

beforeEach(() => {
  now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  user += 10;
  [app, otherInstance, configured].forEach((instance) => instance.prepare());
});

afterEach(() => jest.restoreAllMocks());

describe.each(CASES)('$name', ({ url, max, windowMs, status, role, body, env }) => {
  test(`allows ${max} per window by default, then returns 429 until it resets`, async () => {
    await expectAllowed(app, max, url, { role, body }, status);
    await expectLimited(app, url, { role, body });

    now += windowMs - 1;
    await expectLimited(app, url, { role, body });
    now += 2;
    await expectAllowed(app, 1, url, { role, body }, status);
  });

  test('counts each user separately', async () => {
    await expectAllowed(app, max, url, { role, body }, status);
    await expectLimited(app, url, { role, body });
    await expectAllowed(app, 1, url, { id: user + 1, role, body }, status);
  });

  test('shares one quota between /api and /api/v1', async () => {
    await expectAllowed(app, max, url, { role, body }, status);
    await expectLimited(app, url.replace('/api/', '/api/v1/'), { role, body });
  });

  test('does not limit admins', async () => {
    for (let i = 0; i <= max; i++) {
      const res = await post(app, url, { role: 'admin', body });
      expect(res.status).not.toBe(429);
      expect(res.status).toBeLessThan(500);
    }
  });

  test(`takes its limit from ${env}`, async () => {
    await expectAllowed(configured, 2, url, { role, body }, status);
    await expectLimited(configured, url, { role, body });
  });
});

describe('quota scope', () => {
  test('messages also have a daily limit', async () => {
    await expectAllowed(configured, 2, '/api/messages', {}, 400);
    now += MINUTE + 1;
    await expectAllowed(configured, 1, '/api/messages', {}, 400);
    await expectLimited(configured, '/api/messages');
  });

  test('stock alerts share one quota across products', async () => {
    await expectAllowed(configured, 1, '/api/products/1/alert', {}, 404);
    await expectAllowed(configured, 1, '/api/products/2/alert', {}, 404);
    await expectLimited(configured, '/api/products/3/alert');
  });

  test('both dispute endpoints share one quota, across orders', async () => {
    const body = { order_id: 1, reason: 'Produce arrived spoiled' };
    await expectAllowed(app, 3, '/api/disputes', { body }, 404);
    await expectAllowed(app, 1, '/api/orders/1/dispute', {}, 403);
    await expectAllowed(app, 1, '/api/orders/2/dispute', {}, 403);
    await expectLimited(app, '/api/orders/3/dispute');
    await expectLimited(app, '/api/disputes', { body });
  });

  test('disputes that fail validation do not use up the quota', async () => {
    await expectAllowed(app, 6, '/api/disputes', { body: {} }, 400);
    await expectAllowed(app, 1, '/api/disputes', { body: { order_id: 1, reason: 'Produce arrived spoiled' } }, 404);
  });

  test('import and its deprecated alias share one quota; previews do not use it', async () => {
    const farmer = { role: 'farmer' };
    await expectAllowed(app, 5, '/api/products/import?dry_run=true', farmer, 400);
    await expectAllowed(app, 3, '/api/products/import', farmer, 400);
    await expectAllowed(app, 2, '/api/products/bulk', farmer, 400);
    await expectLimited(app, '/api/products/import', farmer);
    await expectLimited(app, '/api/products/bulk', farmer);
  });
});

describe('across instances', () => {
  /** The subset of ioredis the limiter uses. */
  function fakeRedis() {
    const counts = new Map();
    const expiry = new Map();
    return {
      multi() {
        const results = [];
        return {
          incr(key) {
            counts.set(key, (counts.get(key) || 0) + 1);
            results.push([null, counts.get(key)]);
          },
          pttl(key) {
            results.push([null, expiry.has(key) ? expiry.get(key) - now : -1]);
          },
          exec: async () => results,
        };
      },
      pexpire: async (key, ms) => expiry.set(key, now + ms),
    };
  }

  test('share counters when Redis is configured', async () => {
    const redis = fakeRedis();
    [app, otherInstance].forEach((instance) => instance.prepare(redis));
    await expectAllowed(app, 15, '/api/messages', {}, 400);
    await expectAllowed(otherInstance, 15, '/api/messages', {}, 400);
    await expectLimited(app, '/api/messages');
    await expectLimited(otherInstance, '/api/messages');
  });

  test('count in memory, per instance, without Redis', async () => {
    await expectAllowed(app, 30, '/api/messages', {}, 400);
    await expectLimited(app, '/api/messages');
    await expectAllowed(otherInstance, 1, '/api/messages', {}, 400);
  });

  test('the real cache module exposes what the limiter needs to reach Redis', () => {
    const cache = jest.requireActual('../cache');
    expect(cache.isReady()).toBe(false); // no REDIS_URL in tests
    expect(cache).toHaveProperty('client');
    expect(cache.close).toEqual(expect.any(Function));
  });
});
