/**
 * Input sanitization helpers for user-supplied text.
 *
 * Strips HTML tags and control characters so review text (and similar
 * free-form fields) cannot inject markup or scripts into the UI.
 */

const MAX_REVIEW_LENGTH = 2000;

/**
 * Remove HTML tags, script/style blocks, and control characters from a string.
 *
 * @param {string} input
 * @returns {string}
 */
function sanitizeText(input) {
  if (typeof input !== 'string') {
    return '';
  }

  return input
    // Remove script/style blocks including their contents.
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    // Remove any remaining HTML tags.
    .replace(/<[^>]*>/g, '')
    // Strip control characters except common whitespace.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    // Normalize excessive whitespace.
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Sanitize and truncate review text to the allowed maximum length.
 *
 * @param {string} input
 * @returns {string}
 */
function sanitizeReviewText(input) {
  const cleaned = sanitizeText(input);
  return cleaned.length > MAX_REVIEW_LENGTH
    ? cleaned.slice(0, MAX_REVIEW_LENGTH).trim()
    : cleaned;
}

module.exports = {
  MAX_REVIEW_LENGTH,
  sanitizeText,
  sanitizeReviewText,
};
