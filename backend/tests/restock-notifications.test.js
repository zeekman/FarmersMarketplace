'use strict';

// Only the products router is mounted, and modules restocking doesn't use are stubbed,
// so these tests don't depend on the rest of the app loading.
jest.mock('../src/middleware/validate', () => ({ product: (_req, _res, next) => next() }));
jest.mock('../src/utils/sanitize', () => ({ sanitizeText: (text) => text }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const cache = require('../src/cache');
const db = require('../src/db/schema');
const mailer = require('../src/utils/mailer');
const { sendPushToUser } = require('../src/utils/pushNotifications');
const AutomaticOrderProcessor = require('../src/services/AutomaticOrderProcessor');

const app = express();
app.use(express.json());
app.use('/api/products', require('../src/routes/products'));

const token = jwt.sign({ id: 2, role: 'farmer' }, process.env.JWT_SECRET);
const buyers = [
  { id: 11, email: 'alice@example.com', name: 'Alice' },
  { id: 12, email: 'bob@example.com', name: 'Bob' },
];

let stock;
let readQuantity;
let recipients;

// Responds by statement, tracking stock so repeated and concurrent restocks behave as in the DB.
function fakeQuery(sql, params) {
  if (sql.startsWith('SELECT * FROM products')) {
    return { rows: [{ id: 5, name: 'Tomatoes', farmer_id: 2, quantity: readQuantity ?? stock }], rowCount: 1 };
  }
  if (sql.startsWith('UPDATE products SET quantity')) {
    if (sql.includes('AND quantity = 0') && stock !== 0) return { rows: [], rowCount: 0 };
    stock += params[0];
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('FROM users u')) {
    if (recipients instanceof Error) throw recipients;
    return { rows: recipients, rowCount: recipients.length };
  }
  return { rows: [], rowCount: 0 };
}

const restock = (method = 'post') =>
  request(app)[method]('/api/products/5/restock').set('Authorization', `Bearer ${token}`).send({ quantity: 10 });

beforeEach(() => {
  stock = 0;
  readQuantity = undefined;
  recipients = buyers;
  cache.get.mockResolvedValue({ active: 1, banned: false }); // auth middleware's account status
  db.query.mockImplementation(async (sql, params) => fakeQuery(sql, params));
  sendPushToUser.mockResolvedValue({});
  AutomaticOrderProcessor.mockImplementation(() => ({
    processWaitlistOnRestock: jest.fn().mockResolvedValue({ success: true, processed: 0, skipped: 0 }),
  }));
});

describe.each(['post', 'patch'])('%s /api/products/:id/restock notifications', (method) => {
  test('emails and pushes each interested buyer', async () => {
    const res = await restock(method);

    expect(res.status).toBe(200);
    expect(mailer.sendBackInStockEmail.mock.calls).toEqual([
      [{ email: 'alice@example.com', name: 'Alice', productName: 'Tomatoes' }],
      [{ email: 'bob@example.com', name: 'Bob', productName: 'Tomatoes' }],
    ]);
    expect(sendPushToUser.mock.calls.map(([id]) => id)).toEqual([11, 12]);
    expect(sendPushToUser).toHaveBeenCalledWith(11, {
      title: 'Back in stock',
      body: 'Tomatoes is available again!',
      url: '/product/5',
    });
  });
});

test('reads recipients from stock alerts, favorites and the waitlist', async () => {
  await restock();
  const [sql, params] = db.query.mock.calls.find(([text]) => text.includes('FROM users u'));
  expect(sql).toMatch(/user_id FROM stock_alerts/);
  expect(sql).toMatch(/buyer_id FROM favorites/);
  expect(sql).toMatch(/buyer_id FROM waitlist_entries/);
  expect(params).toEqual([5, 5, 5]);
});

test('does not notify when the product was already in stock', async () => {
  stock = 3;
  expect((await restock()).status).toBe(200);
  expect(stock).toBe(13);
  expect(mailer.sendBackInStockEmail).not.toHaveBeenCalled();
  expect(sendPushToUser).not.toHaveBeenCalled();
});

test('notifies once when two requests both read zero stock', async () => {
  readQuantity = 0;
  await Promise.all([restock(), restock()]);
  expect(stock).toBe(20);
  expect(mailer.sendBackInStockEmail).toHaveBeenCalledTimes(buyers.length);
  expect(sendPushToUser).toHaveBeenCalledTimes(buyers.length);
});

test('notifies again after the product sells out and is restocked', async () => {
  await restock();
  await restock();
  expect(sendPushToUser).toHaveBeenCalledTimes(buyers.length);
  stock = 0;
  await restock();
  expect(sendPushToUser).toHaveBeenCalledTimes(buyers.length * 2);
});

test('a failed email does not affect the push or the other buyers', async () => {
  mailer.sendBackInStockEmail.mockRejectedValueOnce(new Error('SMTP down'));
  expect((await restock()).status).toBe(200);
  expect(mailer.sendBackInStockEmail).toHaveBeenCalledTimes(2);
  expect(sendPushToUser).toHaveBeenCalledTimes(2);
});

test('still reports success when the recipient lookup fails', async () => {
  recipients = new Error('db down');
  expect((await restock()).status).toBe(200);
  expect(stock).toBe(10);
});
