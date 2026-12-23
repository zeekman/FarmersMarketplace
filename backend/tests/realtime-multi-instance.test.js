'use strict';

/**
 * Two app instances (separate module registries and HTTP servers, like two
 * cluster workers) sharing only the realtime bus. Each serves the real stream
 * handlers; order changes go through the real order state machine.
 *
 * redis  runs against an in-process ioredis stand-in, or a real server when
 *        TEST_REDIS_URL is set.
 * pg     runs against DATABASE_URL and is skipped without it (CI's postgres job
 *        sets it).
 */

const http = require('http');
const jwt = require('jsonwebtoken');

// Models the ioredis behaviour we rely on: a client receives 'message' only for
// channels it SUBSCRIBEd to (PSUBSCRIBE would emit 'pmessage' instead).
const mockBroker = new Set();
jest.mock('ioredis', () => {
  if (process.env.TEST_REDIS_URL) return jest.requireActual('ioredis');
  const { EventEmitter } = require('events');
  return class FakeRedis extends EventEmitter {
    constructor() {
      super();
      this.channels = new Set();
      mockBroker.add(this);
    }
    async subscribe(channel) { this.channels.add(channel); }
    async publish(channel, message) {
      setImmediate(() => {
        for (const client of mockBroker) {
          if (client.channels.has(channel)) client.emit('message', channel, message);
        }
      });
    }
    disconnect() { mockBroker.delete(this); }
  };
});

const SECRET = process.env.JWT_SECRET;
const BUYER = 10;
const savedEnv = { ...process.env };
const instances = [];
const streams = [];

async function startInstance() {
  const instance = {};
  jest.isolateModules(() => {
    instance.db = require('../src/db/schema');
    instance.realtime = require('../src/utils/realtime');
    instance.stock = require('../src/utils/stockUpdates');
    instance.pool = process.env.REALTIME_BACKEND === 'pg' ? require('../src/db/postgres') : null;
    instance.orderStatus = require('../src/models/orderStatus');
    const { orderStream, stockStream } = require('../src/routes/sseStreams');
    instance.app = require('express')();
    instance.app.get('/api/orders/stream', orderStream);
    instance.app.get('/api/products/:id/stock-stream', stockStream);
  });
  instance.db.query.mockResolvedValue({ rows: [{ quantity: 50 }] });
  instance.db.withTransaction = (work) => work({
    query: async (sql) => ({
      rows: /^UPDATE orders/.test(sql) ? [{ id: 7, status: 'processing', buyer_id: BUYER }] : [],
    }),
  });
  instance.server = await new Promise((resolve) => {
    const server = instance.app.listen(0, '127.0.0.1', () => resolve(server));
  });
  instance.port = instance.server.address().port;
  await instance.realtime.ready();
  instances.push(instance);
  return instance;
}

// Opens an SSE stream and collects its text.
function openStream(instance, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: instance.port, path, agent: false }, (res) => {
      const stream = { status: res.statusCode, text: '', ended: false, close: () => req.destroy() };
      res.setEncoding('utf8');
      res.on('data', (chunk) => { stream.text += chunk; });
      res.on('close', () => { stream.ended = true; });
      res.on('error', () => {});
      streams.push(stream);
      resolve(stream);
    });
    req.on('error', reject);
  });
}

function openOrderStream(instance, userId = BUYER) {
  const token = jwt.sign({ id: userId, scope: 'stream' }, SECRET);
  return openStream(instance, `/api/orders/stream?token=${token}`);
}

async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const advanceOrder = (instance) => instance.orderStatus.transition(7, 'paid', 'processing');

const count = (text, needle) => text.split(needle).length - 1;
const ORDER_EVENT = 'data: {"id":7,"status":"processing"}\n\n';

afterEach(async () => {
  streams.splice(0).forEach((stream) => stream.close());
  for (const instance of instances.splice(0)) {
    instance.server.closeAllConnections();
    await new Promise((resolve) => instance.server.close(resolve));
    await instance.realtime.close();
    await instance.pool?.end();
  }
  process.env = { ...savedEnv };
});

function useBackend(backend) {
  process.env.REALTIME_BACKEND = backend;
  delete process.env.REDIS_URL;
  if (backend === 'redis') process.env.REDIS_URL = savedEnv.TEST_REDIS_URL || 'redis://fake';
}

describe.each(['redis', 'pg'])('two instances sharing a %s bus', (backend) => {
  const test = backend === 'pg' && !savedEnv.DATABASE_URL ? it.skip : it;

  test('delivers an order status change made on A to the buyer connected to B, once each', async () => {
    useBackend(backend);
    const a = await startInstance();
    const b = await startInstance();
    const onA = await openOrderStream(a);
    const onB = await openOrderStream(b);
    const stranger = await openOrderStream(b, 99);

    await advanceOrder(a);
    await waitFor(() => onA.text.includes(ORDER_EVENT) && onB.text.includes(ORDER_EVENT));

    // A later event on the same ordered bus proves any duplicate would have arrived.
    const stockOnA = await openStream(a, '/api/products/3/stock-stream');
    const stockOnB = await openStream(b, '/api/products/3/stock-stream');
    a.stock.broadcastStockUpdate(3, 41);
    b.stock.broadcastStockUpdate('3', 40);
    for (const stream of [stockOnA, stockOnB]) {
      await waitFor(() => stream.text.includes('{"quantity":41}') && stream.text.includes('{"quantity":40}'));
    }
    expect(count(onA.text, ORDER_EVENT)).toBe(1);
    expect(count(onB.text, ORDER_EVENT)).toBe(1);
    expect(stranger.text).not.toContain('"id":7');
  });

  test('carries large non-ASCII payloads intact', async () => {
    useBackend(backend);
    const a = await startInstance();
    const b = await startInstance();
    const received = [];
    b.realtime.subscribe('big', (event, data) => received.push([event, data]));
    const data = { content: '🥕é"\n:'.repeat(2000) };
    a.realtime.publish('big', 'evt', data);
    await waitFor(() => received.length > 0);
    expect(received).toEqual([['evt', data]]);
  });
});

describe('memory backend', () => {
  it('delivers on the same instance only', async () => {
    useBackend('memory');
    const a = await startInstance();
    const b = await startInstance();
    const onA = await openOrderStream(a);
    const onB = await openOrderStream(b);
    await advanceOrder(a);
    await waitFor(() => onA.text.includes(ORDER_EVENT));
    expect(onB.text).not.toContain(ORDER_EVENT);
  });
});

describe('per-user connection cap', () => {
  it('closes the oldest stream when a user opens a sixth, leaving others alone', async () => {
    useBackend('memory');
    const a = await startInstance();
    const other = await openOrderStream(a, 99);
    const mine = [];
    for (let i = 0; i < 6; i++) mine.push(await openOrderStream(a));

    await waitFor(() => mine[0].ended);
    expect(mine[0].text).toContain('event: connection_limit');
    expect(mine[0].text).toContain('retry: ');

    await advanceOrder(a);
    await waitFor(() => mine.slice(1).every((s) => s.text.includes(ORDER_EVENT)));
    expect(mine.slice(1).some((s) => s.ended)).toBe(false);
    expect(mine[0].text).not.toContain(ORDER_EVENT);
    expect(other.ended).toBe(false);
  });

  it('frees a slot when a stream disconnects', async () => {
    useBackend('memory');
    process.env.SSE_MAX_CONNECTIONS_PER_USER = '2';
    let sse;
    jest.isolateModules(() => { sse = require('../src/utils/sse'); });
    const fake = () => ({ write: jest.fn(), end: jest.fn(), destroy: jest.fn() });
    const [first, second, third] = [fake(), fake(), fake()];
    const unregister = sse.register(first, BUYER);
    sse.register(second, String(BUYER));
    unregister();
    sse.register(third, BUYER);
    expect(second.end).not.toHaveBeenCalled();
    expect(sse.size()).toBe(2);
  });
});

describe('backend selection', () => {
  const { resolveBackend } = require('../src/utils/realtime');
  it.each([
    [{}, 'memory'],
    [{ REALTIME_BACKEND: '' }, 'memory'],
    [{ REDIS_URL: 'redis://x' }, 'redis'],
    [{ REDIS_URL: 'redis://x', REALTIME_BACKEND: 'memory' }, 'memory'],
    [{ DATABASE_URL: 'postgresql://x' }, 'memory'],
    [{ DATABASE_URL: 'postgresql://x', REALTIME_BACKEND: 'pg' }, 'pg'],
  ])('%j selects %s', (env, expected) => expect(resolveBackend(env)).toBe(expected));

  it.each([['redis', /REDIS_URL/], ['pg', /DATABASE_URL/], ['kafka', /must be/]])(
    'rejects an unusable %s configuration',
    (backend, message) => expect(() => resolveBackend({ REALTIME_BACKEND: backend })).toThrow(message)
  );
});
