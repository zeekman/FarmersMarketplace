'use strict';

const fs = require('fs');
const path = require('path');
const Handlebars = require('handlebars');
const nodemailer = require('nodemailer');

const TEMPLATE_DIR = path.join(__dirname, '..', 'templates', 'emails');
const SUPPORTED_LOCALES = ['en', 'sw', 'ar'];
const DEFAULT_LOCALE = 'en';

const templateCache = new Map();

function normalizeLocale(locale) {
  if (!locale || typeof locale !== 'string') return DEFAULT_LOCALE;
  const base = locale.toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LOCALES.includes(base) ? base : DEFAULT_LOCALE;
}

function loadTemplate(name, locale) {
  const resolvedLocale = normalizeLocale(locale);
  const cacheKey = `${name}:${resolvedLocale}`;
  if (templateCache.has(cacheKey)) return templateCache.get(cacheKey);

  const candidates = [
    path.join(TEMPLATE_DIR, resolvedLocale, `${name}.hbs`),
    path.join(TEMPLATE_DIR, DEFAULT_LOCALE, `${name}.hbs`),
  ];

  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      const source = fs.readFileSync(filePath, 'utf8');
      const compiled = Handlebars.compile(source);
      templateCache.set(cacheKey, compiled);
      return compiled;
    }
  }

  throw new Error(`Email template not found: ${name} (${resolvedLocale})`);
}

function renderTemplate(name, locale, data = {}) {
  const template = loadTemplate(name, locale);
  return template(data);
}

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  });
  return transporter;
}

/**
 * Enqueue an email into the email_outbox table instead of sending inline.
 * Request handlers must call this and never talk to SMTP directly.
 */
async function enqueueEmail({ to, subject, template, locale, data, from, replyTo, userId }) {
  if (!to) throw new Error('enqueueEmail requires a recipient');
  if (!template) throw new Error('enqueueEmail requires a template name');

  const db = require('../config/database');
  const resolvedLocale = normalizeLocale(locale);

  const [row] = await db('email_outbox')
    .insert({
      to_address: to,
      from_address: from || process.env.MAIL_FROM || process.env.SMTP_FROM || 'no-reply@example.com',
      reply_to: replyTo || null,
      subject,
      template,
      locale: resolvedLocale,
      payload: JSON.stringify(data || {}),
      user_id: userId || null,
      status: 'pending',
      attempts: 0,
      next_attempt_at: db.fn.now(),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    })
    .returning('*');

  return row;
}

async function isUndeliverable(address) {
  const db = require('../config/database');
  const record = await db('email_suppressions')
    .where({ address: String(address).toLowerCase() })
    .first();
  return Boolean(record && record.undeliverable);
}

/**
 * Send a single outbox row. Skips addresses marked undeliverable.
 * Returns { status: 'sent' | 'skipped' | 'failed', error? }.
 */
async function sendOutboxRow(row) {
  const db = require('../config/database');

  if (await isUndeliverable(row.to_address)) {
    await db('email_outbox')
      .where({ id: row.id })
      .update({ status: 'skipped', updated_at: db.fn.now() });
    return { status: 'skipped' };
  }

  try {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {});
    const html = renderTemplate(row.template, row.locale, payload);

    await getTransporter().sendMail({
      from: row.from_address,
      to: row.to_address,
      replyTo: row.reply_to || undefined,
      subject: row.subject,
      html,
    });

    await db('email_outbox')
      .where({ id: row.id })
      .update({
        status: 'sent',
        attempts: (row.attempts || 0) + 1,
        sent_at: db.fn.now(),
        last_error: null,
        updated_at: db.fn.now(),
      });

    return { status: 'sent' };
  } catch (err) {
    const attempts = (row.attempts || 0) + 1;
    const maxAttempts = Number(process.env.EMAIL_MAX_ATTEMPTS) || 5;
    const baseDelayMs = Number(process.env.EMAIL_RETRY_BASE_MS) || 60 * 1000;
    const delayMs = baseDelayMs * Math.pow(2, attempts - 1);
    const exhausted = attempts >= maxAttempts;

    await db('email_outbox')
      .where({ id: row.id })
      .update({
        status: exhausted ? 'failed' : 'pending',
        attempts,
        last_error: err.message,
        next_attempt_at: exhausted ? null : new Date(Date.now() + delayMs),
        updated_at: db.fn.now(),
      });

    return { status: 'failed', error: err.message };
  }
}

/**
 * Job entry point: process due outbox rows with retry/backoff.
 */
async function processEmailOutbox({ limit = 50 } = {}) {
  const db = require('../config/database');
  const now = new Date();

  const rows = await db('email_outbox')
    .where({ status: 'pending' })
    .andWhere(function () {
      this.whereNull('next_attempt_at').orWhere('next_attempt_at', '<=', now);
    })
    .orderBy('next_attempt_at', 'asc')
    .limit(limit);

  const results = [];
  for (const row of rows) {
    results.push(await sendOutboxRow(row));
  }
  return results;
}

/**
 * Mark an address undeliverable (bounce/complaint).
 */
async function markUndeliverable(address, reason) {
  const db = require('../config/database');
  const normalized = String(address).toLowerCase();
  const existing = await db('email_suppressions').where({ address: normalized }).first();

  if (existing) {
    await db('email_suppressions')
      .where({ address: normalized })
      .update({ undeliverable: true, reason: reason || existing.reason, updated_at: db.fn.now() });
  } else {
    await db('email_suppressions').insert({
      address: normalized,
      undeliverable: true,
      reason: reason || null,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }
}

module.exports = {
  enqueueEmail,
  processEmailOutbox,
  sendOutboxRow,
  renderTemplate,
  normalizeLocale,
  isUndeliverable,
  markUndeliverable,
};
