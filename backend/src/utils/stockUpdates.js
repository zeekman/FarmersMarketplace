const realtime = require('./realtime');

// Local SSE clients: String(productId) -> Set of response objects
const stockClients = new Map();

// Deliver updates published by any instance to this process's clients.
realtime.subscribe('stock', (_event, { productId, quantity }) => {
  const clients = stockClients.get(String(productId));
  if (!clients) return;
  const payload = `data: ${JSON.stringify({ quantity })}\n\n`;
  for (const client of clients) {
    try {
      client.write(payload);
    } catch {
      // Disconnected clients are removed when their request closes.
    }
  }
});

function broadcastStockUpdate(productId, quantity) {
  realtime.publish('stock', 'quantity', { productId, quantity });
}

module.exports = { stockClients, broadcastStockUpdate };
