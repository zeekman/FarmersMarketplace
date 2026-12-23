'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const logger = require('../logger');

// Pub/sub abstraction so realtime fan-out works across processes/instances.
//
// REALTIME_BACKEND selects the transport:
//   memory  in-process only (single instance / tests)
//   redis   Redis pub/sub, requires REDIS_URL
//   pg      PostgreSQL LISTEN/NOTIFY, requires DATABASE_URL
// When unset it is `redis` if REDIS_URL is set, otherwise `memory`.
//
// Usage:
//   const realtime = require('../utils/realtime');
//   realtime.subscribe('messages', (event, data) => { ... });
//   realtime.publish('messages', 'new_message', payload);
//
// Local subscribers are always called directly by publish(), and the bus only
// carries events to *other* instances (each ignores its own by origin id). A bus
// outage therefore never affects clients connected to the publishing instance.
// Delivery to other instances is best-effort: events are not replayed.

const BUS_CHANNEL = 'farmers_realtime';
const PG_RECONNECT_MIN_MS = 1000;
const PG_RECONNECT_MAX_MS = 30000;
// NOTIFY payloads must be shorter than 8000 bytes; leave room for the frame header.
const PG_CHUNK_CHARS = 7900;

const local = new EventEmitter();
local.setMaxListeners(0);

const instanceId = crypto.randomUUID();
let transport = null;

function resolveBackend(env = process.env) {
  const backend = env.REALTIME_BACKEND || (env.REDIS_URL ? 'redis' : 'memory');
  if (!['memory', 'redis', 'pg'].includes(backend)) {
    throw new Error(`REALTIME_BACKEND must be memory, redis or pg (got "${backend}")`);
  }
  if (backend === 'redis' && !env.REDIS_URL) throw new Error('REALTIME_BACKEND=redis requires REDIS_URL');
  if (backend === 'pg' && !env.DATABASE_URL) throw new Error('REALTIME_BACKEND=pg requires DATABASE_URL');
  return backend;
}

function deliver(channel, event, data) {
  for (const handler of local.listeners(channel)) {
    try {
      handler(event, data);
    } catch (error) {
      logger.error('[realtime] Subscriber failed', { channel, event, error: error.message });
    }
  }
}

function onBusMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    logger.warn('[realtime] Ignoring malformed bus message');
    return;
  }
  if (!message || message.origin === instanceId) return;
  deliver(message.channel, message.event, message.data);
}

const memoryTransport = {
  ready: Promise.resolve(),
  send: async () => {},
  close: async () => {},
};

function createRedisTransport(url) {
  const Redis = require('ioredis');
  // Bounded retries so publishes fail instead of piling up during an outage.
  const publisher = new Redis(url, { maxRetriesPerRequest: 3 });
  // Unbounded, so the initial SUBSCRIBE survives Redis starting after the app.
  // ioredis re-subscribes by itself after later reconnects.
  const subscriber = new Redis(url, { maxRetriesPerRequest: null });
  for (const client of [publisher, subscriber]) {
    client.on('error', (error) => logger.warn('[realtime] Redis error', { error: error.message }));
  }
  subscriber.on('message', (_channel, raw) => onBusMessage(raw));
  const ready = subscriber.subscribe(BUS_CHANNEL);
  ready.catch((error) => logger.error('[realtime] Redis subscribe failed', { error: error.message }));

  return {
    ready,
    send: (raw) => publisher.publish(BUS_CHANNEL, raw),
    // disconnect() rather than quit(): quit() waits for a Redis that may be down.
    close: async () => [publisher, subscriber].forEach((client) => client.disconnect()),
  };
}

// Split a message into NOTIFY-sized frames: `<id>:<index>:<count>:<ascii json slice>`.
// Escaping non-ASCII keeps characters equal to bytes and slices always valid.
function toPgFrames(raw) {
  const ascii = raw.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const id = crypto.randomBytes(8).toString('hex');
  const count = Math.ceil(ascii.length / PG_CHUNK_CHARS);
  return Array.from({ length: count }, (_, i) =>
    `${id}:${i}:${count}:${ascii.slice(i * PG_CHUNK_CHARS, (i + 1) * PG_CHUNK_CHARS)}`);
}

// PostgreSQL delivers one transaction's notifications contiguously and in order,
// so only a single message is ever being assembled.
function createPgFrameReader(onMessage) {
  let current = null;
  return (payload) => {
    const match = /^([0-9a-f]+):(\d+):(\d+):([^]*)$/.exec(payload || '');
    if (!match) return;
    const [, id, index, count, slice] = match;
    if (Number(index) === 0) current = { id, parts: [] };
    if (!current || current.id !== id || current.parts.length !== Number(index)) {
      current = null; // joined part-way through
      return;
    }
    current.parts.push(slice);
    if (current.parts.length === Number(count)) {
      const raw = current.parts.join('');
      current = null;
      onMessage(raw);
    }
  };
}

function createPgTransport(connectionString) {
  const { Client } = require('pg');
  const pool = require('../db/postgres');
  let listener = null;
  let timer = null;
  let closed = false;
  let delay = PG_RECONNECT_MIN_MS;
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });

  // LISTEN is bound to a session, so it needs its own connection, not a pooled one.
  const connect = async () => {
    const client = new Client({ connectionString, keepAlive: true, connectionTimeoutMillis: 5000 });
    listener = client;
    let lost = false;
    const reconnect = (error) => {
      if (lost || closed) return;
      lost = true;
      logger.warn('[realtime] PostgreSQL listener lost, reconnecting', { error: error?.message, delayMs: delay });
      client.end().catch(() => {});
      timer = setTimeout(connect, delay);
      timer.unref();
      delay = Math.min(delay * 2, PG_RECONNECT_MAX_MS);
    };
    client.on('error', reconnect);
    client.on('end', () => reconnect());
    const readFrame = createPgFrameReader(onBusMessage);
    client.on('notification', ({ payload }) => readFrame(payload));
    try {
      await client.connect();
      await client.query(`LISTEN ${BUS_CHANNEL}`);
      delay = PG_RECONNECT_MIN_MS;
      markReady();
    } catch (error) {
      reconnect(error);
    }
  };
  connect();

  return {
    ready,
    // One statement, so all frames commit (and are delivered) together.
    send: (raw) => pool.query(
      'SELECT pg_notify($1, frame) FROM unnest($2::text[]) WITH ORDINALITY AS t(frame, n) ORDER BY n',
      [BUS_CHANNEL, toPgFrames(raw)]
    ),
    close: async () => {
      closed = true;
      clearTimeout(timer);
      await listener.end();
    },
  };
}

function init() {
  if (transport) return transport;
  const backend = resolveBackend();
  if (backend === 'redis') transport = createRedisTransport(process.env.REDIS_URL);
  else if (backend === 'pg') transport = createPgTransport(process.env.DATABASE_URL);
  else transport = memoryTransport;
  return transport;
}

// Register a local handler for a channel. Every process registers its own
// handlers, so a published event reaches the subscribers of every instance.
function subscribe(channel, handler) {
  init();
  local.on(channel, handler);
  return () => local.off(channel, handler);
}

// Deliver an event to this process's subscribers and to all other instances.
// Never throws: realtime delivery must not fail the operation that triggered it.
function publish(channel, event, data) {
  deliver(channel, event, data);
  init()
    .send(JSON.stringify({ origin: instanceId, channel, event, data }))
    .catch((error) => logger.warn('[realtime] Publish to other instances failed', {
      channel, event, error: error.message,
    }));
}

// Resolves once this instance is receiving events from the bus.
function ready() {
  return init().ready;
}

async function close() {
  const closing = transport;
  transport = null;
  await closing?.close();
}

module.exports = { subscribe, publish, ready, close, resolveBackend };
