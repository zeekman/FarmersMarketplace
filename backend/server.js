const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const MAX_MESSAGE_LENGTH = 2000;

// ---------------------------------------------------------------------------
// In-memory data stores (replace with DB layer in production)
// ---------------------------------------------------------------------------
const users = new Map();
const orders = new Map();
const messages = new Map(); // id -> message
const blocks = new Map(); // blockerId -> Set<blockedId>
const reports = []; // admin report queue
const sseClients = new Map(); // userId -> Set<res>

// Index: orderId -> Set<messageId> for efficient thread listing
const orderMessageIndex = new Map();
// Index: conversationKey -> Set<messageId>
const conversationIndex = new Map();
// Index: recipientId -> Set<messageId> (unread lookups)
const recipientIndex = new Map();

function conversationKey(a, b) {
  return [a, b].sort().join(':');
}

function addToIndex(index, key, id) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(id);
}

function isPartyToOrder(order, userId) {
  if (!order) return false;
  return order.buyerId === userId || order.farmerId === userId;
}

function isBlocked(senderId, recipientId) {
  const set = blocks.get(recipientId);
  return !!(set && set.has(senderId));
}

// ---------------------------------------------------------------------------
// Sanitization: strip HTML/script content, never auto-link URLs server-side
// ---------------------------------------------------------------------------
function sanitizeBody(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw;
  // Remove script/style blocks entirely
  text = text.replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  // Strip all remaining HTML tags
  text = text.replace(/<[^>]*>/g, '');
  // Decode a few common entities that could be used to smuggle markup
  text = text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  // Re-strip after decoding to catch double-encoded tags
  text = text.replace(/<[^>]*>/g, '');
  // Normalize control characters except newlines/tabs
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return text.trim();
}

// ---------------------------------------------------------------------------
// SSE bus (#1842)
// ---------------------------------------------------------------------------
function broadcastToUser(userId, event, payload) {
  const clients = sseClients.get(userId);
  if (!clients) return;
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch (_) {
      clients.delete(res);
    }
  }
}

app.get('/api/events', (req, res) => {
  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders && res.flushHeaders();
  if (!sseClients.has(userId)) sseClients.set(userId, new Set());
  sseClients.get(userId).add(res);
  req.on('close', () => {
    const set = sseClients.get(userId);
    if (set) set.delete(res);
  });
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
app.post('/api/messages', (req, res) => {
  const { senderId, recipientId, body, orderId } = req.body || {};
  if (!senderId || !recipientId) {
    return res.status(400).json({ error: 'senderId and recipientId required' });
  }
  if (senderId === recipientId) {
    return res.status(400).json({ error: 'cannot message yourself' });
  }
  if (isBlocked(senderId, recipientId)) {
    return res.status(403).json({ error: 'you are blocked by this user' });
  }
  const clean = sanitizeBody(body);
  if (!clean) return res.status(400).json({ error: 'message body required' });
  if (clean.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `message exceeds ${MAX_MESSAGE_LENGTH} characters` });
  }
  if (orderId) {
    const order = orders.get(orderId);
    if (!order) return res.status(404).json({ error: 'order not found' });
    if (!isPartyToOrder(order, senderId)) {
      return res.status(403).json({ error: 'sender is not a party to this order' });
    }
  }
  const id = crypto.randomUUID();
  const message = {
    id,
    senderId,
    recipientId,
    body: clean,
    orderId: orderId || null,
    conversationId: conversationKey(senderId, recipientId),
    createdAt: new Date().toISOString(),
    readAt: null,
  };
  messages.set(id, message);
  addToIndex(conversationIndex, message.conversationId, id);
  addToIndex(recipientIndex, recipientId, id);
  if (orderId) addToIndex(orderMessageIndex, orderId, id);

  broadcastToUser(recipientId, 'message', message);
  res.status(201).json(message);
});

// List a conversation thread (authorization: only participants)
app.get('/api/messages/:conversationId', (req, res) => {
  const { conversationId } = req.params;
  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const participants = conversationId.split(':');
  if (!participants.includes(userId)) {
    return res.status(403).json({ error: 'not a participant in this conversation' });
  }
  const ids = conversationIndex.get(conversationId) || new Set();
  const thread = [...ids].map((id) => messages.get(id)).filter(Boolean);
  thread.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  res.json(thread);
});

// Order thread listing
app.get('/api/orders/:id/messages', (req, res) => {
  const { id } = req.params;
  const userId = req.query.userId;
  const order = orders.get(id);
  if (!order) return res.status(404).json({ error: 'order not found' });
  if (!userId) return res.status(400).json({ error: 'userId required' });
  if (!isPartyToOrder(order, userId)) {
    return res.status(403).json({ error: 'not a party to this order' });
  }
  const ids = orderMessageIndex.get(id) || new Set();
  const thread = [...ids].map((mid) => messages.get(mid)).filter(Boolean);
  thread.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  res.json(thread);
});

// Read receipts
app.patch('/api/messages/:conversationId/read', (req, res) => {
  const { conversationId } = req.params;
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const participants = conversationId.split(':');
  if (!participants.includes(userId)) {
    return res.status(403).json({ error: 'not a participant in this conversation' });
  }
  const ids = conversationIndex.get(conversationId) || new Set();
  const now = new Date().toISOString();
  let updated = 0;
  for (const id of ids) {
    const msg = messages.get(id);
    if (msg && msg.recipientId === userId && !msg.readAt) {
      msg.readAt = now;
      updated += 1;
    }
  }
  res.json({ conversationId, readAt: now, updated });
});

// Unread counts (uses recipientIndex for efficiency)
app.get('/api/messages/unread/:userId', (req, res) => {
  const { userId } = req.params;
  const ids = recipientIndex.get(userId) || new Set();
  const counts = {};
  let total = 0;
  for (const id of ids) {
    const msg = messages.get(id);
    if (msg && !msg.readAt) {
      counts[msg.conversationId] = (counts[msg.conversationId] || 0) + 1;
      total += 1;
    }
  }
  res.json({ userId, total, conversations: counts });
});

// Report a message into the admin queue
app.post('/api/messages/:id/report', (req, res) => {
  const { id } = req.params;
  const { reporterId, reason } = req.body || {};
  const msg = messages.get(id);
  if (!msg) return res.status(404).json({ error: 'message not found' });
  if (!reporterId) return res.status(400).json({ error: 'reporterId required' });
  const report = {
    id: crypto.randomUUID(),
    messageId: id,
    reporterId,
    reason: typeof reason === 'string' ? sanitizeBody(reason) : '',
    status: 'pending',
    createdAt: new Date().toISOString(),
  };
  reports.push(report);
  res.status(201).json(report);
});

// Block a user
app.post('/api/users/:id/block', (req, res) => {
  const { id } = req.params;
  const { blockerId } = req.body || {};
  if (!blockerId) return res.status(400).json({ error: 'blockerId required' });
  if (blockerId === id) return res.status(400).json({ error: 'cannot block yourself' });
  if (!blocks.has(blockerId)) blocks.set(blockerId, new Set());
  blocks.get(blockerId).add(id);
  res.status(201).json({ blockerId, blockedId: id });
});

// ---------------------------------------------------------------------------
// Orders (minimal endpoints to support order-linked threads)
// ---------------------------------------------------------------------------
app.post('/api/orders', (req, res) => {
  const { buyerId, farmerId } = req.body || {};
  if (!buyerId || !farmerId) {
    return res.status(400).json({ error: 'buyerId and farmerId required' });
  }
  const id = crypto.randomUUID();
  const order = { id, buyerId, farmerId, createdAt: new Date().toISOString() };
  orders.set(id, order);
  res.status(201).json(order);
});

app.get('/api/orders/:id', (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) return res.status(404).json({ error: 'order not found' });
  res.json(order);
});

// ---------------------------------------------------------------------------
// Static frontend (if present)
// ---------------------------------------------------------------------------
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

module.exports = app;
