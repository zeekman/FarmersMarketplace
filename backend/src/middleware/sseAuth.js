'use strict';

const crypto = require('crypto');
const db = require('../db/schema');

// Single-use stream tickets. A ticket is an opaque random ID bound to a user and
// expires after STREAM_TICKET_TTL_MS. It is deleted on first use, so a URL that
// leaks into logs or history cannot be replayed.
const STREAM_TICKET_TTL_MS = 60 * 1000;

// ticket -> { userId, expiresAt }
const streamTickets = new Map();

function issueStreamTicket(userId) {
  const now = Date.now();
  for (const [ticket, entry] of streamTickets) {
    if (entry.expiresAt <= now) streamTickets.delete(ticket);
  }

  const ticket = crypto.randomBytes(32).toString('hex');
  streamTickets.set(ticket, { userId: String(userId), expiresAt: now + STREAM_TICKET_TTL_MS });
  return { ticket, expiresIn: STREAM_TICKET_TTL_MS / 1000 };
}

// Returns the bound user ID, or null if the ticket is unknown or expired.
// The ticket is removed either way.
function consumeStreamTicket(ticket) {
  const entry = streamTickets.get(ticket);
  if (!entry) return null;
  streamTickets.delete(ticket);
  return entry.expiresAt > Date.now() ? entry.userId : null;
}

/**
 * Shared authentication middleware for every SSE endpoint.
 *
 * Only single-use tickets minted by `POST /messages/stream-ticket` are accepted.
 * No JWT is ever read from the query string, so bearer credentials never end up
 * in access logs, proxy logs, browser history or Referer headers.
 *
 * The account must still exist, be active and not banned.
 */
async function sseAuth(req, res, next) {
  const ticket = req.query.ticket;

  if (!ticket) {
    return res.status(401).json({ error: 'Missing stream ticket' });
  }

  const userId = consumeStreamTicket(String(ticket));
  if (!userId) {
    return res.status(401).json({ error: 'Invalid or expired stream ticket' });
  }

  try {
    const { rows } = await db.query(
      'SELECT id, name, role, active, banned_at FROM users WHERE id = $1',
      [userId]
    );
    const user = rows[0];
    if (!user) {
      return res.status(401).json({ error: 'Invalid stream ticket' });
    }
    if (user.banned_at) {
      return res.status(403).json({ error: 'Account is banned' });
    }
    if (user.active === false) {
      return res.status(403).json({ error: 'Account is not active' });
    }

    req.user = user;
    req.userId = user.id;
    return next();
  } catch (err) {
    return res.status(500).json({ error: 'Failed to authenticate stream ticket' });
  }
}

module.exports = sseAuth;
module.exports.sseAuth = sseAuth;
module.exports.issueStreamTicket = issueStreamTicket;
