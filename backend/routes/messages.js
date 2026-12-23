const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticate } = require('../middleware/auth');
const { broadcast } = require('../services/sseBus');

const MAX_BODY_LENGTH = 2000;

// Strip HTML tags and control characters; never auto-link URLs server-side.
function sanitizeBody(body) {
  if (typeof body !== 'string') return '';
  return body
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, MAX_BODY_LENGTH);
}

async function isOrderParty(orderId, userId) {
  const { rows } = await pool.query(
    'SELECT 1 FROM orders WHERE id = $1 AND (buyer_id = $2 OR farmer_id = $2) LIMIT 1',
    [orderId, userId]
  );
  return rows.length > 0;
}

async function isBlocked(senderId, recipientId) {
  const { rows } = await pool.query(
    'SELECT 1 FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2 LIMIT 1',
    [recipientId, senderId]
  );
  return rows.length > 0;
}

// GET /api/orders/:id/messages - list the order thread
router.get('/orders/:id/messages', authenticate, async (req, res) => {
  try {
    const orderId = req.params.id;
    const userId = req.user.id;
    if (!(await isOrderParty(orderId, userId))) {
      return res.status(403).json({ error: 'Not authorized to view this order thread' });
    }
    const { rows } = await pool.query(
      `SELECT m.id, m.sender_id, m.recipient_id, m.order_id, m.body, m.read_at, m.created_at
       FROM messages m
       WHERE m.order_id = $1
       ORDER BY m.created_at ASC`,
      [orderId]
    );
    res.json({ messages: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load order messages' });
  }
});

// GET /api/messages - list conversations with unread counts
router.get('/messages', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { rows } = await pool.query(
      `SELECT m.id, m.sender_id, m.recipient_id, m.order_id, m.body, m.read_at, m.created_at,
              (SELECT COUNT(*) FROM messages u
               WHERE u.recipient_id = $1 AND u.sender_id = m.sender_id
                 AND u.read_at IS NULL) AS unread_count
       FROM messages m
       WHERE m.sender_id = $1 OR m.recipient_id = $1
       ORDER BY m.created_at DESC`,
      [userId]
    );
    res.json({ messages: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load messages' });
  }
});

// POST /api/messages - send a message (optionally tied to an order)
router.post('/messages', authenticate, async (req, res) => {
  try {
    const senderId = req.user.id;
    const { recipient_id, order_id, body } = req.body || {};
    const cleanBody = sanitizeBody(body);
    if (!recipient_id || !cleanBody) {
      return res.status(400).json({ error: 'recipient_id and body are required' });
    }
    if (order_id && !(await isOrderParty(order_id, senderId))) {
      return res.status(403).json({ error: 'Sender is not a party to this order' });
    }
    if (await isBlocked(senderId, recipient_id)) {
      return res.status(403).json({ error: 'You have been blocked by this user' });
    }
    const { rows } = await pool.query(
      `INSERT INTO messages (sender_id, recipient_id, order_id, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, sender_id, recipient_id, order_id, body, read_at, created_at`,
      [senderId, recipient_id, order_id || null, cleanBody]
    );
    const message = rows[0];
    broadcast('message', { recipient_id, message });
    res.status(201).json({ message });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// PATCH /api/messages/:conversationId/read - mark conversation read
router.patch('/messages/:conversationId/read', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const conversationId = req.params.conversationId;
    const { rows } = await pool.query(
      `UPDATE messages
       SET read_at = NOW()
       WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL
       RETURNING id`,
      [userId, conversationId]
    );
    res.json({ updated: rows.length });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark messages read' });
  }
});

// POST /api/users/:id/block - block a user
router.post('/users/:id/block', authenticate, async (req, res) => {
  try {
    const blockerId = req.user.id;
    const blockedId = req.params.id;
    if (blockerId === blockedId) {
      return res.status(400).json({ error: 'Cannot block yourself' });
    }
    await pool.query(
      `INSERT INTO user_blocks (blocker_id, blocked_id)
       VALUES ($1, $2)
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
      [blockerId, blockedId]
    );
    res.status(201).json({ blocked: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to block user' });
  }
});

// POST /api/messages/:id/report - report a message to admin queue
router.post('/messages/:id/report', authenticate, async (req, res) => {
  try {
    const reporterId = req.user.id;
    const messageId = req.params.id;
    const { reason } = req.body || {};
    const { rows: msgRows } = await pool.query(
      'SELECT id, sender_id, recipient_id FROM messages WHERE id = $1',
      [messageId]
    );
    if (msgRows.length === 0) {
      return res.status(404).json({ error: 'Message not found' });
    }
    const msg = msgRows[0];
    if (msg.sender_id !== reporterId && msg.recipient_id !== reporterId) {
      return res.status(403).json({ error: 'Not authorized to report this message' });
    }
    const { rows } = await pool.query(
      `INSERT INTO message_reports (message_id, reporter_id, reason)
       VALUES ($1, $2, $3)
       RETURNING id, message_id, reporter_id, reason, status, created_at`,
      [messageId, reporterId, reason || null]
    );
    res.status(201).json({ report: rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to report message' });
  }
});

module.exports = router;
