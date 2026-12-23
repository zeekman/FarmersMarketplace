const jwt = require('jsonwebtoken');
const db = require('../db/schema');
const sse = require('../utils/sse');
const { orderClients } = require('../utils/orderUpdates');
const { stockClients } = require('../utils/stockUpdates');

const HEARTBEAT_MS = 30000;

function startStream(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
}

// Adds the response to clientsByKey until it closes. userId, when known, counts
// the stream towards that user's connection cap.
function trackStream(req, res, clientsByKey, key, userId) {
  if (!clientsByKey.has(key)) clientsByKey.set(key, new Set());
  clientsByKey.get(key).add(res);
  const unregisterSse = sse.register(res, userId);

  // Heartbeat prevents proxy timeouts
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, HEARTBEAT_MS);

  req.on('close', () => {
    clearInterval(heartbeat);
    unregisterSse();
    const clients = clientsByKey.get(key);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) clientsByKey.delete(key);
    }
  });
}

// GET /api/orders/stream — SSE for real-time order status (auth via ?token= query param)
async function orderStream(req, res) {
  const token = req.query.token;
  if (!token) return res.status(401).json({ error: 'No token' });
  let user;
  try {
    user = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (user.scope !== 'stream') return res.status(401).json({ error: 'Invalid token' });
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  startStream(res);
  trackStream(req, res, orderClients, String(user.id), user.id);
}

// GET /api/products/:id/stock-stream — public SSE endpoint
async function stockStream(req, res) {
  const productId = req.params.id;
  const { rows } = await db.query('SELECT quantity FROM products WHERE id = $1', [productId]);
  if (!rows[0]) return res.status(404).json({ error: 'Product not found' });

  startStream(res);
  // Send current stock immediately
  res.write(`data: ${JSON.stringify({ quantity: rows[0].quantity })}\n\n`);
  trackStream(req, res, stockClients, String(productId));
}

module.exports = { orderStream, stockStream };
