/**
 * Tests for backend/src/routes/messages.js — issue #1000 and #1875
 *
 * Covers sending a message, listing conversation history, the unread-count
 * endpoint before/after marking as read, and that a user can never read or
 * send as another account (every query is scoped by the authenticated
 * req.user.id from the verified JWT, never by a client-supplied id).
 *
 * Issue #1875 adds order-linked threads, read receipts, blocking, reporting,
 * and server-side sanitization without auto-linking URLs.
 */

const jwt = require('jsonwebtoken');
const { request, app, mockQuery } = require('./setup');

const SECRET = process.env.JWT_SECRET || 'test-secret-for-jest';
const buyerToken = jwt.sign({ id: 10, role: 'buyer' }, SECRET);
const farmerToken = jwt.sign({ id: 20, role: 'farmer' }, SECRET);
const adminToken = jwt.sign({ id: 30, role: 'admin' }, SECRET);

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
});

// ── POST /api/messages ────────────────────────────────────────────────────────
describe('POST /api/messages', () => {
  it('sends a message from an authenticated buyer to a farmer', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 }) // receiver exists
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }) // INSERT RETURNING id
      .mockResolvedValueOnce({
        rows: [{ id: 1, sender_id: 10, receiver_id: 20, content: 'Hello!' }],
        rowCount: 1,
      }); // SELECT the inserted row

    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 20, content: 'Hello!' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(1);
  });

  it('sanitizes HTML in the message content before storing it', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 2 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 2 }], rowCount: 1 });

    await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 20, content: '<script>alert(1)</script>' });

    const insertCall = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
    expect(insertCall[1][3]).toBe('alert(1)');
  });

  it('does not auto-link URLs in the stored message body', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 4 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 4 }], rowCount: 1 });

    await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 20, content: 'see https://example.com/order' });

    const insertCall = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
    expect(insertCall[1][3]).toBe('see https://example.com/order');
    expect(insertCall[1][3]).not.toContain('<a ');
  });

  it('always uses the authenticated user as sender, ignoring a spoofed sender_id', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 3 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 3 }], rowCount: 1 });

    await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ sender_id: 999, receiver_id: 20, content: 'hi' });

    const insertCall = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
    expect(insertCall[1][0]).toBe(10); // buyerToken's id, not the spoofed 999
  });

  it('returns 400 when receiver_id or content is missing', async () => {
    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ content: 'no receiver' });
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 404 when the receiver does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 9999, content: 'hi' });
    expect(res.status).toBe(404);
  });

  it('returns 400 when messaging yourself', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 10 }], rowCount: 1 }); // "receiver" is self
    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 10, content: 'hi me' });
    expect(res.status).toBe(400);
  });

  it('returns 401 without auth', async () => {
    const res = await request(app).post('/api/messages').send({ receiver_id: 20, content: 'hi' });
    expect(res.status).toBe(401);
  });
});

// ── Order-linked threads (#1875) ───────────────────────────────────────────────
describe('order-linked messages', () => {
  it('stores order_id when the sender is a party to the order', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 }) // receiver exists
      .mockResolvedValueOnce({ rows: [{ id: 55 }], rowCount: 1 }) // order party check
      .mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 }) // INSERT RETURNING id
      .mockResolvedValueOnce({ rows: [{ id: 7, order_id: 55 }], rowCount: 1 });

    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 20, content: 'about order', order_id: 55 });

    expect(res.status).toBe(201);
    const insertCall = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'));
    expect(insertCall[1]).toContain(55);
  });

  it('rejects an order_id the sender is not a party to', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 }) // receiver exists
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }); // not a party

    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ receiver_id: 20, content: 'sneaky', order_id: 55 });

    expect(res.status).toBe(403);
  });

  it('GET /api/orders/:id/messages lists the order thread for a party', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 55 }], rowCount: 1 }) // party check
      .mockResolvedValueOnce({
        rows: [{ id: 1, order_id: 55, content: 'about order' }],
        rowCount: 1,
      });

    const res = await request(app)
      .get('/api/orders/55/messages')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it('GET /api/orders/:id/messages forbids non-parties', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await request(app)
      .get('/api/orders/55/messages')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status).toBe(403);
  });
});

// ── GET /api/messages (conversation list) ──────────────────────────────────────
describe('GET /api/messages', () => {
  it("lists the authenticated user's conversations", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          other_user_id: 20,
          other_user_name: 'Farmer Joe',
          last_message: 'Hello!',
          unread_count: 0,
        },
      ],
      rowCount: 1,
    });

    const res = await request(app)
      .get('/api/messages')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].other_user_name).toBe('Farmer Joe');
  });

  it('returns 401 without auth', async () => {
    const res = await request(app).get('/api/messages');
    expect(res.status).toBe(401);
  });
});

// ── GET /api/messages/:userId (conversation history) ───────────────────────────
describe('GET /api/messages/:userId', () => {
  it('returns messages exchanged with the given user, scoped to the caller', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // mark-as-read update
      .mockResolvedValueOnce({ rows: [{ total: '2' }], rowCount: 1 }) // count
      .mockResolvedValueOnce({
        rows: [
          { id: 1, sender_id: 10, receiver_id: 20, content: 'Hi' },
          { id: 2, sender_id: 20, receiver_id: 10, content: 'Hey back' },
        ],
        rowCount: 2,
      });

    const res = await request(app)
      .get('/api/messages/20')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.total).toBe(2);

    // The history query is always scoped by the authenticated caller's id
    // (from the verified JWT), never by anything the client can control —
    // so a user can never read another account's conversation.
    const historyCall = mockQuery.mock.calls.find(([sql]) => sql.includes('s.name as sender_name'));
    expect(historyCall[1]).toEqual([10, 20, 20, 0]);
  });

  it('returns 400 for a non-numeric userId', async () => {
    const res = await request(app)
      .get('/api/messages/not-a-number')
      .set('Authorization', `Bearer ${buyerToken}`);
    expect(res.status).toBe(400);
  });

  it('returns 401 without auth', async () => {
    const res = await request(app).get('/api/messages/20');
    expect(res.status).toBe(401);
  });
});

// ── Unread count, before and after marking as read ─────────────────────────────
describe('unread-count lifecycle', () => {
  it('GET /api/messages/unread-count reflects unread messages before marking as read', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '2' }], rowCount: 1 });

    const res = await request(app)
      .get('/api/messages/unread-count')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
  });

  it('POST /:conversation_id/read marks messages read and returns the updated unread_count', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }) // participant check
      .mockResolvedValueOnce({ rows: [], rowCount: 2 }) // UPDATE read_at
      .mockResolvedValueOnce({ rows: [{ count: '0' }], rowCount: 1 }); // recomputed unread count

    const res = await request(app)
      .post('/api/messages/10/read')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.unread_count).toBe(0);
  });

  it('POST /:conversation_id/read returns 404 for a conversation the caller was never part of', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // no shared messages

    const res = await request(app)
      .post('/api/messages/999/read')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status).toBe(404);
  });

  it('PATCH /api/messages/:conversationId/read sets read_at for the caller', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }) // participant check
      .mockResolvedValueOnce({ rows: [], rowCount: 2 }) // UPDATE read_at
      .mockResolvedValueOnce({ rows: [{ count: '0' }], rowCount: 1 }); // recomputed unread count

    const res = await request(app)
      .patch('/api/messages/10/read')
      .set('Authorization', `Bearer ${farmerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.unread_count).toBe(0);
    const updateCall = mockQuery.mock.calls.find(([sql]) => sql.includes('read_at'));
    expect(updateCall[1][0]).toBe(20); // scoped to authenticated caller
  });
});

// ── Blocking (#1875) ───────────────────────────────────────────────────────────
describe('POST /api/users/:id/block', () => {
  it('blocks a user and prevents them from messaging the blocker', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 20 }], rowCount: 1 }) // target exists
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }); // INSERT block

    const res = await request(app)
      .post('/api/users/20/block')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('rejects messages from a blocked user', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 10 }], rowCount: 1 }) // receiver exists
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }); // block exists

    const res = await request(app)
      .post('/api/messages')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ receiver_id: 10, content: 'let me in' });

    expect(res.status).toBe(403);
  });

  it('returns 400 when blocking yourself', async () => {
    const res = await request(app)
      .post('/api/users/10/block')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(400);
  });
});

// ── Reporting (#1875) ──────────────────────────────────────────────────────────
describe('POST /api/messages/:id/report', () => {
  it('adds a report to the admin queue', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1, sender_id: 20, receiver_id: 10 }], rowCount: 1 }) // message exists
      .mockResolvedValueOnce({ rows: [{ id: 9 }], rowCount: 1 }); // INSERT report

    const res = await request(app)
      .post('/api/messages/1/report')
      .set('Authorization', `Bearer ${buyerToken}`)
      .send({ reason: 'abusive language' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
  });

  it('forbids reporting a message the caller is not part of', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await request(app)
      .post('/api/messages/1/report')
      .set('Authorization', `Bearer ${farmerToken}`)
      .send({ reason: 'spam' });

    expect(res.status).toBe(404);
  });

  it('returns 401 without auth', async () => {
    const res = await request(app).post('/api/messages/1/report').send({ reason: 'spam' });
    expect(res.status).toBe(401);
  });
});
