const express = require('express');
const router = express.Router();
const { authenticate, requireAdmin } = require('../middleware/auth');
const db = require('../db');
const { adminContractAlerts } = require('../services/alerts');
const escrowClient = require('../services/escrowClient');

// Ensure the escrow_discrepancies table exists (works on PostgreSQL and SQLite).
const ensureDiscrepanciesTable = async () => {
  const isPg = db.client && db.client.config && db.client.config.client === 'pg';
  if (isPg) {
    await db.raw(`
      CREATE TABLE IF NOT EXISTS escrow_discrepancies (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        db_state TEXT NOT NULL,
        chain_state TEXT NOT NULL,
        detected_at TIMESTAMP NOT NULL DEFAULT NOW(),
        resolved_at TIMESTAMP NULL
      )
    `);
  } else {
    await db.raw(`
      CREATE TABLE IF NOT EXISTS escrow_discrepancies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        db_state TEXT NOT NULL,
        chain_state TEXT NOT NULL,
        detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at DATETIME NULL
      )
    `);
  }
};

// GET /api/admin/escrow/discrepancies
router.get('/escrow/discrepancies', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const includeResolved = req.query.includeResolved === 'true';
    const rows = await db('escrow_discrepancies')
      .where((qb) => {
        if (!includeResolved) qb.whereNull('resolved_at');
      })
      .orderBy('detected_at', 'desc');
    res.json({ discrepancies: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load escrow discrepancies', detail: err.message });
  }
});

// POST /api/admin/escrow/discrepancies/:id/sync
// Safe direction only: sync DB to chain. Never mutate chain state from DB.
router.post('/escrow/discrepancies/:id/sync', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const discrepancy = await db('escrow_discrepancies').where({ id: req.params.id }).first();
    if (!discrepancy) return res.status(404).json({ error: 'Discrepancy not found' });
    if (discrepancy.resolved_at) return res.status(400).json({ error: 'Discrepancy already resolved' });

    const chainState = await escrowClient.getEscrowState(discrepancy.order_id);
    if (!chainState) {
      return res.status(409).json({ error: 'Unable to read on-chain escrow state; refusing to sync' });
    }

    // Only sync DB to chain when chain state is authoritative and differs.
    if (chainState === discrepancy.db_state) {
      await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
      return res.json({ synced: false, message: 'States already match' });
    }

    await db('orders').where({ id: discrepancy.order_id }).update({ escrow_state: chainState });
    await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
    res.json({ synced: true, order_id: discrepancy.order_id, db_state: chainState });
  } catch (err) {
    res.status(500).json({ error: 'Failed to sync discrepancy', detail: err.message });
  }
});

// POST /api/admin/escrow/discrepancies/:id/investigate
router.post('/escrow/discrepancies/:id/investigate', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const discrepancy = await db('escrow_discrepancies').where({ id: req.params.id }).first();
    if (!discrepancy) return res.status(404).json({ error: 'Discrepancy not found' });
    if (discrepancy.resolved_at) return res.status(400).json({ error: 'Discrepancy already resolved' });

    await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
    res.json({ investigated: true, id: discrepancy.id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark discrepancy investigated', detail: err.message });
const { pool } = require('../db/postgres');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');

// GET /api/admin/users
// Filters: role, status (active|banned|deactivated|unverified), created_from, created_to,
// has_disputes, search (case-insensitive email or name)
router.get('/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const {
      role,
      status,
      created_from,
      created_to,
      has_disputes,
      search,
      page = 1,
      limit = 50,
    } = req.query;

    const conditions = [];
    const params = [];
    let idx = 1;

    if (role) {
      conditions.push(`u.role = $${idx++}`);
      params.push(role);
    }

    if (status) {
      switch (status) {
        case 'active':
          conditions.push(`u.is_active = TRUE AND u.is_banned = FALSE AND u.email_verified = TRUE`);
          break;
        case 'banned':
          conditions.push(`u.is_banned = TRUE`);
          break;
        case 'deactivated':
          conditions.push(`u.is_active = FALSE`);
          break;
        case 'unverified':
          conditions.push(`u.email_verified = FALSE`);
          break;
        default:
          return res.status(400).json({ error: 'Invalid status filter' });
      }
    }

    if (created_from) {
      conditions.push(`u.created_at >= $${idx++}`);
      params.push(created_from);
    }

    if (created_to) {
      conditions.push(`u.created_at <= $${idx++}`);
      params.push(created_to);
    }

    if (has_disputes === 'true' || has_disputes === '1') {
      conditions.push(`EXISTS (SELECT 1 FROM disputes d WHERE d.user_id = u.id)`);
    }

    if (search) {
      conditions.push(`(LOWER(u.email) LIKE LOWER($${idx}) OR LOWER(u.name) LIKE LOWER($${idx}))`);
      params.push(`%${search}%`);
      idx++;
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (Number(page) - 1) * Number(limit);

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM users u ${where}`,
      params
    );

    const result = await pool.query(
      `SELECT u.id, u.email, u.name, u.role, u.is_active, u.is_banned, u.email_verified,
              u.ban_reason, u.banned_by, u.banned_at, u.ban_expires_at, u.created_at
       FROM users u ${where}
       ORDER BY u.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, Number(limit), offset]
    );

    res.json({
      users: result.rows,
      total: countResult.rows[0].total,
      page: Number(page),
      limit: Number(limit),
    });
  } catch (err) {
    console.error('Admin users filter error:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// POST /api/admin/users/bulk
// Body: { action: 'ban'|'unban'|'verify_email'|'force_logout', user_ids: [], reason?, expires_at? }
router.post('/users/bulk', requireAuth, requireAdmin, async (req, res) => {
  const { action, user_ids, reason, expires_at } = req.body || {};

  if (!Array.isArray(user_ids) || user_ids.length === 0) {
    return res.status(400).json({ error: 'user_ids must be a non-empty array' });
  }

  const validActions = ['ban', 'unban', 'verify_email', 'force_logout'];
  if (!validActions.includes(action)) {
    return res.status(400).json({ error: `Invalid action. Must be one of: ${validActions.join(', ')}` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const results = [];

    for (const userId of user_ids) {
      try {
        if (action === 'ban') {
          await client.query(
            `UPDATE users
             SET is_banned = TRUE, ban_reason = $1, banned_by = $2, banned_at = NOW(), ban_expires_at = $3
             WHERE id = $4`,
            [reason || null, req.user.id, expires_at || null, userId]
          );

          // Hide farmer products and pause open auctions/flash sales; leave escrows untouched.
          const userRow = await client.query('SELECT role FROM users WHERE id = $1', [userId]);
          if (userRow.rows[0] && userRow.rows[0].role === 'farmer') {
            await client.query('UPDATE products SET is_active = FALSE WHERE farmer_id = $1', [userId]);
            await client.query(
              `UPDATE auctions SET status = 'paused' WHERE farmer_id = $1 AND status = 'open'`,
              [userId]
            );
            await client.query(
              `UPDATE flash_sales SET status = 'paused' WHERE farmer_id = $1 AND status = 'open'`,
              [userId]
            );
          }
        } else if (action === 'unban') {
          await client.query(
            `UPDATE users
             SET is_banned = FALSE, ban_reason = NULL, banned_by = NULL, banned_at = NULL, ban_expires_at = NULL
             WHERE id = $1`,
            [userId]
          );
        } else if (action === 'verify_email') {
          await client.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [userId]);
        } else if (action === 'force_logout') {
          await client.query('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1', [userId]);
        }

        await logAudit(client, {
          actor_id: req.user.id,
          action: `bulk_${action}`,
          target_type: 'user',
          target_id: userId,
          metadata: { reason: reason || null, expires_at: expires_at || null },
        });

        results.push({ user_id: userId, success: true });
      } catch (innerErr) {
        console.error(`Bulk ${action} failed for user ${userId}:`, innerErr);
        results.push({ user_id: userId, success: false, error: innerErr.message });
      }
    }

    await client.query('COMMIT');
    res.json({ action, results });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Bulk action error:', err);
    res.status(500).json({ error: 'Bulk action failed' });
  } finally {
    client.release();
  }
});

// GET /api/admin/appeals - admin queue of ban appeals
router.get('/appeals', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status = 'pending' } = req.query;
    const result = await pool.query(
      `SELECT a.id, a.user_id, a.ban_id, a.reason, a.status, a.created_at,
              u.email, u.name
       FROM appeals a
       JOIN users u ON u.id = a.user_id
       WHERE a.status = $1
       ORDER BY a.created_at DESC`,
      [status]
    );
    res.json({ appeals: result.rows });
  } catch (err) {
    console.error('Admin appeals error:', err);
    res.status(500).json({ error: 'Failed to fetch appeals' });
  }
});

module.exports = router;
