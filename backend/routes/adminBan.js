const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticate, requireAdmin } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');

// GET /api/admin/users - list users with filters
router.get('/users', authenticate, requireAdmin, async (req, res) => {
  try {
    const {
      role,
      status,
      created_from,
      created_to,
      has_disputes,
      search,
      page = 1,
      limit = 20,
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
          conditions.push(`u.is_active = true AND u.is_banned = false AND u.email_verified = true`);
          break;
        case 'banned':
          conditions.push(`u.is_banned = true`);
          break;
        case 'deactivated':
          conditions.push(`u.is_active = false`);
          break;
        case 'unverified':
          conditions.push(`u.email_verified = false`);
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

    if (has_disputes === 'true') {
      conditions.push(`EXISTS (SELECT 1 FROM disputes d WHERE d.user_id = u.id)`);
    }

    if (search) {
      conditions.push(`(LOWER(u.email) LIKE $${idx} OR LOWER(u.name) LIKE $${idx})`);
      params.push(`%${search.toLowerCase()}%`);
      idx++;
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const offset = (Number(page) - 1) * Number(limit);

    const countResult = await pool.query(
      `SELECT COUNT(*) FROM users u ${where}`,
      params
    );
    const total = Number(countResult.rows[0].count);

    const result = await pool.query(
      `SELECT u.id, u.email, u.name, u.role, u.is_active, u.is_banned,
              u.email_verified, u.created_at, u.ban_reason, u.banned_by,
              u.banned_at, u.ban_expires_at
       FROM users u ${where}
       ORDER BY u.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, Number(limit), offset]
    );

    res.json({
      users: result.rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (err) {
    console.error('Error listing users:', err);
    res.status(500).json({ error: 'Failed to list users' });
  }
});

// POST /api/admin/users/bulk - bulk actions
router.post('/users/bulk', authenticate, requireAdmin, async (req, res) => {
  const { userIds, action, reason, expires_at } = req.body;

  if (!Array.isArray(userIds) || userIds.length === 0) {
    return res.status(400).json({ error: 'userIds must be a non-empty array' });
  }

  const validActions = ['ban', 'unban', 'verify_email', 'force_logout'];
  if (!validActions.includes(action)) {
    return res.status(400).json({ error: `Invalid action. Must be one of: ${validActions.join(', ')}` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const results = [];

    for (const userId of userIds) {
      try {
        if (action === 'ban') {
          await client.query(
            `UPDATE users SET is_banned = true, ban_reason = $1, banned_by = $2,
             banned_at = NOW(), ban_expires_at = $3 WHERE id = $4`,
            [reason || null, req.user.id, expires_at || null, userId]
          );
          // Hide farmer products and pause open auctions/flash sales
          await client.query(
            `UPDATE products SET is_active = false WHERE farmer_id = $1`,
            [userId]
          );
          await client.query(
            `UPDATE auctions SET status = 'paused' WHERE farmer_id = $1 AND status = 'active'`,
            [userId]
          );
          await client.query(
            `UPDATE flash_sales SET status = 'paused' WHERE farmer_id = $1 AND status = 'active'`,
            [userId]
          );
        } else if (action === 'unban') {
          await client.query(
            `UPDATE users SET is_banned = false, ban_reason = NULL, banned_by = NULL,
             banned_at = NULL, ban_expires_at = NULL WHERE id = $1`,
            [userId]
          );
        } else if (action === 'verify_email') {
          await client.query(
            `UPDATE users SET email_verified = true WHERE id = $1`,
            [userId]
          );
        } else if (action === 'force_logout') {
          await client.query(
            `UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1`,
            [userId]
          );
        }

        await logAudit(client, {
          admin_id: req.user.id,
          action: `bulk_${action}`,
          target_type: 'user',
          target_id: userId,
          details: { reason: reason || null, expires_at: expires_at || null },
        });

        results.push({ userId, success: true });
      } catch (err) {
        results.push({ userId, success: false, error: err.message });
      }
    }

    await client.query('COMMIT');
    res.json({ results });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error in bulk action:', err);
    res.status(500).json({ error: 'Bulk action failed' });
  } finally {
    client.release();
  }
});

// GET /api/admin/appeals - admin queue for ban appeals
router.get('/appeals', authenticate, requireAdmin, async (req, res) => {
  try {
    const { status = 'pending' } = req.query;
    const result = await pool.query(
      `SELECT a.id, a.user_id, a.ban_id, a.reason, a.status, a.created_at,
              u.email, u.name
       FROM ban_appeals a
       JOIN users u ON u.id = a.user_id
       WHERE a.status = $1
       ORDER BY a.created_at DESC`,
      [status]
    );
    res.json({ appeals: result.rows });
  } catch (err) {
    console.error('Error fetching appeals:', err);
    res.status(500).json({ error: 'Failed to fetch appeals' });
  }
});

module.exports = router;
