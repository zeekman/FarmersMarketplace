'use strict';

const { Readable } = require('stream');

// The export module is required lazily so the test file can still be loaded
// even if the implementation is being wired up in parallel.
let exportModule;
try {
  exportModule = require('../routes/export');
} catch (err) {
  exportModule = {};
}

const {
  escapeCsvCell,
  formatCsvRow,
  formatJsonLine,
  buildExportFilename,
  streamExport,
  LARGE_EXPORT_THRESHOLD,
} = exportModule;

/**
 * Minimal async cursor that mimics a DB cursor (e.g. pg-cursor / mongoose cursor).
 * It yields rows in batches and tracks how many rows were pulled so tests can
 * assert that rows are consumed lazily rather than materialised up front.
 */
function createFakeCursor(rows, batchSize = 100) {
  let offset = 0;
  let pulled = 0;

  return {
    get pulled() {
      return pulled;
    },
    async read() {
      const batch = rows.slice(offset, offset + batchSize);
      offset += batch.length;
      pulled += batch.length;
      return batch;
    },
    async close() {
      // no-op
    },
  };
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

describe('export CSV injection protection', () => {
  const dangerous = ['=SUM(A1:A2)', '+1+1', '-2+3', '@cmd', '\tleading-tab', '\rleading-cr'];

  test.each(dangerous)('prefixes a single quote for %j', (value) => {
    const escaped = escapeCsvCell(value);
    expect(escaped.startsWith("'")).toBe(true);
    expect(escaped).toBe(`'${value}`);
  });

  test('leaves safe text untouched', () => {
    expect(escapeCsvCell('Tomatoes')).toBe('Tomatoes');
    expect(escapeCsvCell('Buyer note')).toBe('Buyer note');
  });

  test('escapes quotes and commas per RFC 4180', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
  });

  test('formats a full row with injection-safe cells', () => {
    const row = formatCsvRow(['=HYPERLINK("http://evil")', 'ok', 42]);
    expect(row.startsWith("'")).toBe(true);
    expect(row).toContain('ok');
    expect(row).toContain('42');
  });
});

describe('export filename', () => {
  test('includes the date range in Content-Disposition filename', () => {
    const name = buildExportFilename('csv', '2024-01-01', '2024-12-31');
    expect(name).toMatch(/2024-01-01/);
    expect(name).toMatch(/2024-12-31/);
    expect(name.endsWith('.csv')).toBe(true);
  });

  test('supports jsonl format', () => {
    const name = buildExportFilename('jsonl', '2024-01-01', '2024-12-31');
    expect(name.endsWith('.jsonl')).toBe(true);
  });
});

describe('streaming export', () => {
  test('streams rows from a cursor without buffering everything', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      id: i,
      product: `Product ${i}`,
      amount: i * 1.5,
    }));
    const cursor = createFakeCursor(rows, 50);

    const stream = streamExport(cursor, { format: 'csv' });
    const output = await collectStream(stream);

    const lines = output.trim().split('\n');
    // header + 1000 rows
    expect(lines.length).toBe(rows.length + 1);
    expect(cursor.pulled).toBe(rows.length);
  });

  test('emits JSON lines for jsonl format', async () => {
    const rows = [
      { id: 1, product: '=evil' },
      { id: 2, product: 'safe' },
    ];
    const cursor = createFakeCursor(rows, 10);

    const stream = streamExport(cursor, { format: 'jsonl' });
    const output = await collectStream(stream);

    const parsed = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(parsed).toHaveLength(2);
    expect(parsed[0].product).toBe('=evil');
  });

  test('escapes injection payloads in streamed CSV output', async () => {
    const rows = [{ id: 1, product: '=cmd|\'/C calc\'!A0' }];
    const cursor = createFakeCursor(rows, 10);

    const stream = streamExport(cursor, { format: 'csv' });
    const output = await collectStream(stream);

    expect(output).toContain("'=cmd");
  });

  test('large exports are flagged for background processing', () => {
    expect(LARGE_EXPORT_THRESHOLD).toBe(50000);
  });
});
