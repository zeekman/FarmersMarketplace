const db = require('../db');

/**
 * Middleware that blocks requests from banned users.
 *
 * - Automatically lifts expired bans (expires_at <= now) and lets the request through.
 * - Includes the ban reason in the error response so the user can appeal.
 */
async function requireNotBanned(req, res, next) {
  try {
    const userId = req.user && (req.user.id || req.user.userId);
    if (!userId) {
      return next();
    }

    const result = await db.query(
      `SELECT id, reason, banned_at, expires_at
         FROM user_bans
        WHERE user_id = $1
          AND lifted_at IS NULL
        ORDER BY banned_at DESC
        LIMIT 1`,
      [userId]
    );

    const ban = result.rows && result.rows[0];
    if (!ban) {
      return next();
    }

    if (ban.expires_at && new Date(ban.expires_at).getTime() <= Date.now()) {
      await db.query(
        `UPDATE user_bans
            SET lifted_at = NOW(),
                lifted_reason = 'expired'
          WHERE id = $1`,
        [ban.id]
      );
      return next();
    }

    return res.status(403).json({
      error: 'Account is banned',
      code: 'ACCOUNT_BANNED',
      reason: ban.reason || null,
      banned_at: ban.banned_at || null,
      expires_at: ban.expires_at || null,
      appeal_endpoint: '/api/appeals',
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = requireNotBanned;
module.exports.requireNotBanned = requireNotBanned;
