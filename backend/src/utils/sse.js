'use strict';

const DEFAULT_MAX_PER_USER = 5;
// How long a capped-out client waits before reconnecting. EventSource reconnects
// by itself, so without this, tabs over the cap would keep evicting each other.
const EVICTED_RETRY_MS = 60000;
const EVICTED_DESTROY_MS = 1000;

const clients = new Set();
// String(userId) -> Set of responses, oldest first
const clientsByUser = new Map();

function maxPerUser() {
  const parsed = parseInt(process.env.SSE_MAX_CONNECTIONS_PER_USER, 10);
  return parsed > 0 ? parsed : DEFAULT_MAX_PER_USER;
}

function unregister(res, key) {
  clients.delete(res);
  const userClients = clientsByUser.get(key);
  if (!userClients) return;
  userClients.delete(res);
  if (userClients.size === 0) clientsByUser.delete(key);
}

function evict(res, key) {
  unregister(res, key);
  try {
    res.write(`retry: ${EVICTED_RETRY_MS}\nevent: connection_limit\ndata: {"reason":"too_many_connections"}\n\n`);
    res.end();
  } catch {
    // The connection may already have closed.
  }
  // A peer that stopped reading never lets end() finish; free its descriptor anyway.
  setTimeout(() => res.destroy?.(), EVICTED_DESTROY_MS).unref();
}

/**
 * Track an open SSE response so it can be closed on shutdown. With a userId it
 * also counts towards that user's cap across all of this process's streams;
 * going over the cap closes the user's oldest connection.
 */
function register(res, userId) {
  clients.add(res);
  if (userId == null) return () => clients.delete(res);

  const key = String(userId);
  if (!clientsByUser.has(key)) clientsByUser.set(key, new Set());
  const userClients = clientsByUser.get(key);
  userClients.add(res);
  while (userClients.size > maxPerUser()) evict(userClients.values().next().value, key);
  return () => unregister(res, key);
}

function closeAll(event = 'shutdown', data = { reason: 'server_shutdown' }) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
      res.end();
    } catch {
      // The connection may already have closed.
    }
    clients.delete(res);
  }
  clientsByUser.clear();
}

function size() {
  return clients.size;
}

module.exports = { register, closeAll, size };
