const crypto = require('crypto');
const config = require('../config');

const STELLAR_PUBLIC_KEY_RE = /^G[A-Z2-7]{55}$/;
const ASSET_CODE_RE = /^[A-Za-z0-9]{1,12}$/;
const DEFAULT_QUOTE_TTL_SECONDS = 30;
const DEFAULT_SLIPPAGE_PCT = 0.5;

/**
 * Parses a `pay_asset` string into a normalized descriptor.
 * Accepted formats: `native` or `CODE:ISSUER`.
 * @param {string} payAsset
 * @returns {{ raw: string, isNative: boolean, code: string, issuer: string|null }}
 */
function parsePayAsset(payAsset) {
  if (typeof payAsset !== 'string' || !payAsset.trim()) {
    const e = new Error('pay_asset must be "native" or "CODE:ISSUER"');
    e.code = 'invalid_pay_asset';
    throw e;
  }
  const trimmed = payAsset.trim();
  if (trimmed === 'native') {
    return { raw: 'native', isNative: true, code: 'XLM', issuer: null };
  }
  const parts = trimmed.split(':');
  if (parts.length !== 2) {
    const e = new Error('pay_asset must be "native" or "CODE:ISSUER"');
    e.code = 'invalid_pay_asset';
    throw e;
  }
  const [code, issuer] = parts;
  if (!ASSET_CODE_RE.test(code) || !STELLAR_PUBLIC_KEY_RE.test(issuer)) {
    const e = new Error('pay_asset must have a valid Stellar asset code and issuer public key');
    e.code = 'invalid_pay_asset';
    throw e;
  }
  return { raw: `${code}:${issuer}`, isNative: false, code, issuer };
}

/**
 * Returns the active allow-list of payment assets (`native` or `CODE:ISSUER`).
 * Reads `process.env.ALLOWED_PAY_ASSETS` dynamically when set, falling back to `config.allowedPayAssets`.
 * @returns {string[]}
 */
function getAllowedPayAssets() {
  if (typeof process.env.ALLOWED_PAY_ASSETS === 'string' && process.env.ALLOWED_PAY_ASSETS.trim() !== '') {
    return process.env.ALLOWED_PAY_ASSETS
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(config.allowedPayAssets) && config.allowedPayAssets.length > 0) {
    return config.allowedPayAssets;
  }
  return ['native', `USDC:${config.usdcIssuer}`];
}

/**
 * Parses and validates `pay_asset` against the configured allow-list.
 * @param {string} payAsset
 * @returns {{ raw: string, isNative: boolean, code: string, issuer: string|null }}
 */
function validatePayAsset(payAsset) {
  const parsed = parsePayAsset(payAsset);
  const allowList = getAllowedPayAssets();
  if (!allowList.includes(parsed.raw)) {
    const e = new Error(`Payment asset "${parsed.raw}" is not in the allowed payment assets list`);
    e.code = 'unsupported_pay_asset';
    throw e;
  }
  return parsed;
}

/**
 * Returns the configured slippage cap percentage (e.g. 0.5 for 0.5%).
 * @returns {number}
 */
function getSlippagePct() {
  const raw = process.env.PATH_PAYMENT_SLIPPAGE_PCT;
  if (raw !== undefined && raw !== '') {
    const parsed = parseFloat(raw);
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
  }
  return typeof config.pathPaymentSlippagePct === 'number' ? config.pathPaymentSlippagePct : DEFAULT_SLIPPAGE_PCT;
}

/**
 * Returns the quote TTL in seconds (default 30s).
 * @returns {number}
 */
function getQuoteTtlSeconds() {
  const raw = process.env.PATH_QUOTE_TTL_SECONDS;
  if (raw !== undefined && raw !== '') {
    const parsed = parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return typeof config.pathQuoteTtlSeconds === 'number' ? config.pathQuoteTtlSeconds : DEFAULT_QUOTE_TTL_SECONDS;
}

/**
 * Computes `max_send = estimate * (1 + slippagePct / 100)` rounded to 7 decimal places (Stellar stroop precision).
 * @param {number} estimatedSourceAmount
 * @param {number} [slippagePct]
 * @returns {number}
 */
function computeMaxSend(estimatedSourceAmount, slippagePct = getSlippagePct()) {
  return parseFloat((Number(estimatedSourceAmount) * (1 + Number(slippagePct) / 100)).toFixed(7));
}

function signQuotePayload(payloadB64) {
  const secret = config.jwtSecret || process.env.JWT_SECRET || 'path-quote-secret';
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

/**
 * Issues a stateless HMAC-signed price quote valid for `getQuoteTtlSeconds()` (default 30s).
 */
function createSignedQuote({ payAsset, destAmount, sourceAmount, maxSend, slippagePct, path = [], nowMs = Date.now() }) {
  const ttlSeconds = getQuoteTtlSeconds();
  const expMs = nowMs + ttlSeconds * 1000;
  const payload = {
    pay_asset: payAsset,
    dest_amount: parseFloat(Number(destAmount).toFixed(7)),
    source_amount: parseFloat(Number(sourceAmount).toFixed(7)),
    max_send: parseFloat(Number(maxSend).toFixed(7)),
    slippage_pct: Number(slippagePct),
    path: Array.isArray(path) ? path : [],
    iat: nowMs,
    exp: expMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signQuotePayload(payloadB64);
  return {
    quoteId: `${payloadB64}.${sig}`,
    quotedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expMs).toISOString(),
    ttlSeconds,
    payload,
  };
}

/**
 * Verifies a signed quote token's integrity, 30s expiry, and binding to the order's pay_asset and dest_amount.
 */
function verifySignedQuote(quoteId, { expectedPayAsset, expectedDestAmount, nowMs = Date.now() } = {}) {
  if (typeof quoteId !== 'string' || !quoteId.includes('.')) {
    const e = new Error('Invalid quote_id format');
    e.code = 'invalid_quote';
    throw e;
  }
  const [payloadB64, providedSig] = quoteId.split('.');
  if (!payloadB64 || !providedSig) {
    const e = new Error('Invalid quote_id format');
    e.code = 'invalid_quote';
    throw e;
  }
  const expectedSig = signQuotePayload(payloadB64);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    const e = new Error('Invalid quote signature');
    e.code = 'invalid_quote';
    throw e;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    const e = new Error('Malformed quote payload');
    e.code = 'invalid_quote';
    throw e;
  }
  if (typeof payload.exp !== 'number' || nowMs > payload.exp) {
    const e = new Error('Price quote has expired; please request a new quote');
    e.code = 'quote_expired';
    throw e;
  }
  if (expectedPayAsset && payload.pay_asset !== expectedPayAsset) {
    const e = new Error('Quote pay_asset does not match order pay_asset');
    e.code = 'quote_mismatch';
    throw e;
  }
  if (expectedDestAmount != null && Math.abs(Number(payload.dest_amount) - Number(expectedDestAmount)) > 1e-7) {
    const e = new Error('Quote destination amount does not match order total');
    e.code = 'quote_mismatch';
    throw e;
  }
  return payload;
}

module.exports = {
  parsePayAsset,
  getAllowedPayAssets,
  validatePayAsset,
  getSlippagePct,
  getQuoteTtlSeconds,
  computeMaxSend,
  createSignedQuote,
  verifySignedQuote,
};
