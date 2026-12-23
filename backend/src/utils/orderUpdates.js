const realtime = require('./realtime');

// Local SSE clients: String(userId) -> Set of response objects
const orderClients = new Map();

// Deliver updates published by any instance to this process's clients.
realtime.subscribe('orders', (_event, { userId, orderId, status }) => {
  const clients = orderClients.get(String(userId));
  if (!clients) return;
  const payload = `data: ${JSON.stringify({ id: orderId, status })}\n\n`;
  for (const client of clients) {
    try {
      client.write(payload);
    } catch {
      // Disconnected clients are removed when their request closes.
    }
  }
});

// Call only after the status change has been committed.
function broadcastOrderUpdate(userId, orderId, status) {
  if (userId == null) return;
  realtime.publish('orders', 'status', { userId, orderId, status });
}

module.exports = { orderClients, broadcastOrderUpdate };
