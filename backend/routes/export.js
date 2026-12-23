const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { Readable } = require('stream');

const INJECTION_PREFIXES = ['=', '+', '-', '@', '\t', '\r'];
const BACKGROUND_THRESHOLD = 50000;
const SIGNED_LINK_TTL_MS = 15 * 60 * 1000;

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (INJECTION_PREFIXES.some((p) => str.startsWith(p))) {
    return "'" + str;
  }
  return str;
}

function formatCsvRow(row, columns) {
  return columns
    .map((col) => {
      const cell = escapeCsvCell(row[col]);
      if (/[",\n\r]/.test(cell)) {
        return '"' + cell.replace(/"/g, '""') + '"';
      }
      return cell;
    })
    .join(',');
}

function formatJsonLine(row) {
  const safe = {};
  for (const [key, value] of Object.entries(row)) {
    safe[key] = typeof value === 'string' ? escapeCsvCell(value) : value;
  }
  return JSON.stringify(safe);
}

function buildFilename(format, from, to) {
  const range = [from, to].filter(Boolean).join('_') || 'all';
  const ext = format === 'jsonl' ? 'jsonl' : 'csv';
  return `export_${range}.${ext}`;
}

function signToken(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
  if (payload.exp && Date.now() > payload.exp) return null;
  return payload;
}

async function streamRows(res, cursor, columns, format) {
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Content-Type', format === 'jsonl' ? 'application/x-ndjson' : 'text/csv');

  if (format === 'csv') {
    res.write(columns.join(',') + '\n');
  }

  const source = new Readable({
    read() {},
  });
  source.pipe(res);

  try {
    for await (const row of cursor) {
      const line = format === 'jsonl' ? formatJsonLine(row) : formatCsvRow(row, columns);
      if (!source.push(line + '\n')) {
        await new Promise((resolve) => source.once('drain', resolve));
      }
    }
  } finally {
    source.push(null);
  }
}

router.get('/export', async (req, res) => {
  const { format = 'csv', from, to } = req.query;
  if (!['csv', 'jsonl'].includes(format)) {
    return res.status(400).json({ error: 'Unsupported format. Use csv or jsonl.' });
  }

  const columns = ['id', 'product', 'buyer', 'quantity', 'amount', 'createdAt'];
  const filename = buildFilename(format, from, to);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

  const cursor = req.app.locals.db
    ? req.app.locals.db.collection('sales').find({}).cursor()
    : [];

  await streamRows(res, cursor, columns, format);
});

router.post('/export/background', async (req, res) => {
  const { format = 'csv', from, to, email } = req.body || {};
  if (!['csv', 'jsonl'].includes(format)) {
    return res.status(400).json({ error: 'Unsupported format. Use csv or jsonl.' });
  }
  if (!email) {
    return res.status(400).json({ error: 'Email is required for background exports.' });
  }

  const secret = process.env.EXPORT_SIGNING_SECRET || 'change-me';
  const token = signToken(
    { format, from, to, email, exp: Date.now() + SIGNED_LINK_TTL_MS },
    secret
  );
  const link = `${req.protocol}://${req.get('host')}/export/download?token=${encodeURIComponent(token)}`;

  if (typeof req.app.locals.sendExportEmail === 'function') {
    await req.app.locals.sendExportEmail(email, link);
  }

  return res.status(202).json({ message: 'Export queued', link });
});

router.get('/export/download', async (req, res) => {
  const secret = process.env.EXPORT_SIGNING_SECRET || 'change-me';
  const payload = verifyToken(req.query.token, secret);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired download link.' });
  }

  const { format, from, to } = payload;
  const columns = ['id', 'product', 'buyer', 'quantity', 'amount', 'createdAt'];
  const filename = buildFilename(format, from, to);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

  const cursor = req.app.locals.db
    ? req.app.locals.db.collection('sales').find({}).cursor()
    : [];

  await streamRows(res, cursor, columns, format);
});

module.exports = router;
module.exports.escapeCsvCell = escapeCsvCell;
module.exports.formatCsvRow = formatCsvRow;
module.exports.formatJsonLine = formatJsonLine;
module.exports.buildFilename = buildFilename;
module.exports.BACKGROUND_THRESHOLD = BACKGROUND_THRESHOLD;
