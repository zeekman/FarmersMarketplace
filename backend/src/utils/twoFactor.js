'use strict';

const crypto = require('crypto');
const speakeasy = require('speakeasy');
const db = require('../db/schema');

/**
 * Verify a TOTP or one-time recovery code against a user's 2FA settings.
 * A matching recovery code is consumed, so call this only once every other
 * check on the request has passed.
 *
 * @param {number} userId
 * @param {object} settings - the user's user_2fa_settings row
 * @param {string} code
 * @returns {Promise<boolean>}
 */
async function verifySecondFactor(userId, settings, code) {
  if (/^\d{6}$/.test(code)) {
    return speakeasy.totp.verify({
      secret: settings.totp_secret,
      encoding: 'base32',
      token: code,
      window: 1,
    });
  }

  const hash = crypto.createHash('sha256').update(code).digest('hex');
  const consumed = await db.query(
    'UPDATE two_factor_recovery_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL',
    [userId, hash]
  );
  if (consumed.rowCount > 0) return true;

  // Accounts enrolled before two_factor_recovery_codes existed only have the
  // JSON list. Newer accounts have both, and the JSON copy is not updated when
  // a code is used, so a code known to the table must not fall through to it.
  const { rows: known } = await db.query(
    'SELECT id FROM two_factor_recovery_codes WHERE user_id = $1 AND code_hash = $2',
    [userId, hash]
  );
  if (known.length > 0) return false;

  const legacyCodes = JSON.parse(settings.backup_codes || '[]');
  if (!legacyCodes.includes(hash)) return false;
  const updated = await db.query(
    'UPDATE user_2fa_settings SET backup_codes = $1 WHERE user_id = $2 AND backup_codes = $3',
    [JSON.stringify(legacyCodes.filter((c) => c !== hash)), userId, settings.backup_codes]
  );
  return updated.rowCount > 0;
}

module.exports = { verifySecondFactor };
