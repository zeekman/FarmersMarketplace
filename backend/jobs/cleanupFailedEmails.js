/**
 * cleanupFailedEmails
 *
 * Retention policy for the `email_outbox` table (issue #1855):
 *   - Rows with status `sent` are kept for 30 days, then deleted.
 *   - Rows with status `failed` (retries exhausted) are kept for 90 days so
 *     support can investigate delivery problems, then deleted.
 *   - Rows with status `pending` are never touched by this job; the outbox
 *     sender job owns them.
 *   - Rows with status `skipped` (undeliverable / bounced address) are kept
 *     for 90 days, matching `failed`, then deleted.
 *
 * The job is idempotent and safe to run on a schedule (e.g. daily).
 */

const SENT_RETENTION_DAYS = 30;
const FAILED_RETENTION_DAYS = 90;
const SKIPPED_RETENTION_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

function cutoff(days, now) {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Delete expired rows from `email_outbox` according to the retention policy.
 *
 * @param {object} deps
 * @param {object} deps.db - database handle exposing `query(sql, params)`.
 * @param {Date}   [deps.now] - injectable clock for tests.
 * @returns {Promise<{sent:number, failed:number, skipped:number}>}
 */
async function cleanupFailedEmails({ db, now = new Date() } = {}) {
  if (!db || typeof db.query !== 'function') {
    throw new Error('cleanupFailedEmails requires a db handle with query()');
  }

  const sentCutoff = cutoff(SENT_RETENTION_DAYS, now);
  const failedCutoff = cutoff(FAILED_RETENTION_DAYS, now);
  const skippedCutoff = cutoff(SKIPPED_RETENTION_DAYS, now);

  const sentResult = await db.query(
    'DELETE FROM email_outbox WHERE status = $1 AND created_at < $2',
    ['sent', sentCutoff]
  );
  const failedResult = await db.query(
    'DELETE FROM email_outbox WHERE status = $1 AND created_at < $2',
    ['failed', failedCutoff]
  );
  const skippedResult = await db.query(
    'DELETE FROM email_outbox WHERE status = $1 AND created_at < $2',
    ['skipped', skippedCutoff]
  );

  return {
    sent: sentResult?.rowCount ?? 0,
    failed: failedResult?.rowCount ?? 0,
    skipped: skippedResult?.rowCount ?? 0,
  };
}

module.exports = cleanupFailedEmails;
module.exports.cleanupFailedEmails = cleanupFailedEmails;
module.exports.SENT_RETENTION_DAYS = SENT_RETENTION_DAYS;
module.exports.FAILED_RETENTION_DAYS = FAILED_RETENTION_DAYS;
module.exports.SKIPPED_RETENTION_DAYS = SKIPPED_RETENTION_DAYS;
