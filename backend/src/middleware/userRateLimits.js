/**
 * userRateLimits.js
 *
 * Per-user limits for write endpoints that can be used to spam other users or
 * tie up the server. Maximums come from RATE_LIMIT_*_USER_* env vars (config.js).
 * Counters are shared through Redis when REDIS_URL is set, otherwise in-memory.
 * Admins are exempt. Mount after `auth`, which sets req.user.
 */

const { userRateLimits: limits } = require('../config');
const { createPerUserRateLimiter } = require('./rateLimitPerUser');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const limiter = (name, max, windowMs) =>
  createPerUserRateLimiter(max, windowMs, { name, exemptRoles: ['admin'] });

const bulkUploadLimit = limiter('bulk-upload', limits.bulkUploadsPerHour, HOUR);
const bulkPreviewLimit = limiter('bulk-preview', limits.bulkPreviewsPerHour, HOUR);

/** True for ?dry_run=true|1, which validates an import without writing. */
function isDryRun(req) {
  return req.query.dry_run === 'true' || req.query.dry_run === '1';
}

module.exports = {
  messagePerMinuteLimit: limiter('messages:minute', limits.messagesPerMinute, MINUTE),
  messagePerDayLimit: limiter('messages:day', limits.messagesPerDay, DAY),
  reviewLimit: limiter('reviews', limits.reviewsPerHour, HOUR),
  // Shared by POST /disputes and POST /orders/:id/dispute.
  disputeLimit: limiter('disputes', limits.disputesPerDay, DAY),
  stockAlertLimit: limiter('stock-alerts', limits.alertsPerDay, DAY),
  // The import UI previews every file before committing it, so previews have their
  // own allowance; otherwise each import would cost two uploads.
  bulkImportLimit: (req, res, next) =>
    (isDryRun(req) ? bulkPreviewLimit : bulkUploadLimit)(req, res, next),
  isDryRun,
};
