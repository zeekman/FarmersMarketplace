'use strict';

const crypto = require('crypto');
const { Readable } = require('stream');

const LARGE_EXPORT_THRESHOLD = 50000;
const DOWNLOAD_LINK_TTL_MS = 24 * 60 * 60 * 1000;
const CSV_INJECTION_PREFIXES = ['=', '+', '-', '@', '\t', '\r'];

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const needsPrefix = CSV_INJECTION_PREFIXES.some((p) => str.startsWith(p));
  const safe = needsPrefix ? `'${str}` : str;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatDateRange(startDate, endDate) {
  const fmt = (d) => (d ? new Date(d).toISOString().slice(0, 10) : 'all');
  return `${fmt(startDate)}_${fmt(endDate)}`;
}

function buildFilename(format, startDate, endDate) {
  const ext = format === 'jsonl' ? 'jsonl' : 'csv';
  return `export_${formatDateRange(startDate, endDate)}.${ext}`;
}

function signDownloadToken(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyDownloadToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  if (payload.exp && Date.now() > payload.exp) return null;
  return payload;
}

function serializeRow(row, columns, format) {
  if (format === 'jsonl') {
    return JSON.stringify(row) + '\n';
  }
  return columns.map((col) => escapeCsvCell(row[col])).join(',') + '\n';
}

function createExportStream(cursor, columns, format) {
  const header = format === 'jsonl' ? '' : columns.map(escapeCsvCell).join(',') + '\n';
  let headerSent = false;
  return new Readable({
    read() {
      if (!headerSent) {
        headerSent = true;
        if (header) this.push(header);
      }
      cursor
        .next()
        .then(({ value, done }) => {
          if (done) {
            this.push(null);
            return;
          }
          this.push(serializeRow(value, columns, format));
        })
        .catch((err) => this.destroy(err));
    },
  });
}

async function streamExportToResponse(res, cursor, columns, format, startDate, endDate) {
  const filename = buildFilename(format, startDate, endDate);
  const contentType = format === 'jsonl' ? 'application/x-ndjson' : 'text/csv';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Transfer-Encoding', 'chunked');
  const stream = createExportStream(cursor, columns, format);
  await new Promise((resolve, reject) => {
    stream.on('error', reject);
    res.on('finish', resolve);
    res.on('error', reject);
    stream.pipe(res);
  });
}

async function runExportJob({ cursor, columns, format, startDate, endDate, count, secret, sendEmail, userEmail }) {
  if (count <= LARGE_EXPORT_THRESHOLD) {
    return { mode: 'sync' };
  }
  const token = signDownloadToken(
    { format, startDate, endDate, exp: Date.now() + DOWNLOAD_LINK_TTL_MS },
    secret
  );
  const link = `/api/export/download?token=${encodeURIComponent(token)}`;
  if (typeof sendEmail === 'function') {
    await sendEmail(userEmail, link);
  }
  return { mode: 'background', link, token };
}

module.exports = {
  LARGE_EXPORT_THRESHOLD,
  DOWNLOAD_LINK_TTL_MS,
  escapeCsvCell,
  buildFilename,
  signDownloadToken,
  verifyDownloadToken,
  serializeRow,
  createExportStream,
  streamExportToResponse,
  runExportJob,
};
