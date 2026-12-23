const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Handlebars = require('handlebars');
const { query } = require('../config/database');
const logger = require('../utils/logger');
const mailer = require('../utils/mailer');

const TEMPLATE_DIR = path.join(__dirname, '..', 'templates', 'emails');
const SUPPORTED_LOCALES = ['en', 'sw', 'ar'];
const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 60 * 1000;
const FAILED_RETENTION_DAYS = 30;

const templateCache = new Map();

function normalizeLocale(locale) {
  if (!locale) return 'en';
  const base = String(locale).toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LOCALES.includes(base) ? base : 'en';
}

function loadTemplate(name, locale) {
  const lang = normalizeLocale(locale);
  const key = `${name}:${lang}`;
  if (templateCache.has(key)) return templateCache.get(key);

  const candidates = [
    path.join(TEMPLATE_DIR, lang, `${name}.hbs`),
    path.join(TEMPLATE_DIR, 'en', `${name}.hbs`),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    throw new Error(`Email template not found: ${name} (${lang})`);
  }
  const source = fs.readFileSync(file, 'utf8');
  const compiled = Handlebars.compile(source);
  templateCache.set(key, compiled);
  return compiled;
}

function renderTemplate(name, locale, data) {
  const template = loadTemplate(name, locale);
  return template(data || {});
}

async function isUndeliverable(email) {
  const result = await query(
    'SELECT undeliverable FROM email_suppression WHERE email = $1',
    [String(email).toLowerCase()]
  );
  return result.rows.length > 0 && result.rows[0].undeliverable === true;
}

async function enqueueEmail({ to, subject, template, data, locale, userId }) {
  const normalizedTo = String(to).toLowerCase();
  if (await isUndeliverable(normalizedTo)) {
    logger.info(`Skipping email to undeliverable address: ${normalizedTo}`);
    return null;
  }

  const resolvedLocale = normalizeLocale(locale);
  const html = template ? renderTemplate(template, resolvedLocale, data) : (data && data.html) || '';
  const text = template ? renderTemplate(`${template}.text`, resolvedLocale, data) : (data && data.text) || '';

  const result = await query(
    `INSERT INTO email_outbox (to_address, subject, html, text, locale, user_id, status, attempts, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, NOW())
     RETURNING id`,
    [normalizedTo, subject, html, text, resolvedLocale, userId || null]
  );
  return result.rows[0].id;
}

async function processOutbox(limit = 50) {
  const due = await query(
    `SELECT * FROM email_outbox
     WHERE status = 'pending' AND next_attempt_at <= NOW()
     ORDER BY next_attempt_at ASC
     LIMIT $1`,
    [limit]
  );

  for (const row of due.rows) {
    if (await isUndeliverable(row.to_address)) {
      await query(
        `UPDATE email_outbox SET status = 'skipped', last_error = 'undeliverable', updated_at = NOW() WHERE id = $1`,
        [row.id]
      );
      continue;
    }

    try {
      await mailer.send({ to: row.to_address, subject: row.subject, html: row.html, text: row.text });
      await query(
        `UPDATE email_outbox SET status = 'sent', sent_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [row.id]
      );
    } catch (err) {
      const attempts = row.attempts + 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      const backoffMs = BASE_BACKOFF_MS * Math.pow(2, attempts - 1);
      await query(
        `UPDATE email_outbox
         SET attempts = $2,
             status = $3,
             last_error = $4,
             next_attempt_at = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [
          row.id,
          attempts,
          exhausted ? 'failed' : 'pending',
          err.message,
          new Date(Date.now() + backoffMs),
        ]
      );
      logger.warn(`Email ${row.id} attempt ${attempts} failed: ${err.message}`);
    }
  }
}

function verifyWebhookSignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = String(signature).replace(/^sha256=/, '');
  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(provided, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

async function handleBounceWebhook(rawBody, signature, secret) {
  if (!verifyWebhookSignature(rawBody, signature, secret)) {
    const err = new Error('Invalid webhook signature');
    err.status = 401;
    throw err;
  }

  const payload = JSON.parse(rawBody.toString('utf8'));
  const events = Array.isArray(payload) ? payload : payload.events || [payload];

  for (const event of events) {
    const type = event.event || event.type;
    if (type !== 'bounce' && type !== 'complaint') continue;
    const email = event.email || (event.recipient && event.recipient.email);
    if (!email) continue;
    await query(
      `INSERT INTO email_suppression (email, undeliverable, reason, updated_at)
       VALUES ($1, TRUE, $2, NOW())
       ON CONFLICT (email) DO UPDATE SET undeliverable = TRUE, reason = EXCLUDED.reason, updated_at = NOW()`,
      [String(email).toLowerCase(), type]
    );
  }
}

async function cleanupFailedEmails() {
  const cutoff = new Date(Date.now() - FAILED_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await query(
    `DELETE FROM email_outbox WHERE status = 'failed' AND updated_at < $1`,
    [cutoff]
  );
}

module.exports = {
  enqueueEmail,
  processOutbox,
  handleBounceWebhook,
  verifyWebhookSignature,
  cleanupFailedEmails,
  renderTemplate,
  normalizeLocale,
  MAX_ATTEMPTS,
  FAILED_RETENTION_DAYS,
};
