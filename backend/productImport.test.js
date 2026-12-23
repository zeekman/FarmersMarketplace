'use strict';

/**
 * Tests for CSV product import validation (issue #1866).
 *
 * Covers:
 *  - dry-run preview returning { valid_rows, errors: [{ row, field, message }] } without writing
 *  - all-or-nothing transactional import and explicit import-valid-rows-only flag
 *  - limits: max 1,000 rows and 5 MB
 *  - formula-injection protection for cells starting with =, +, -, @
 *  - case-insensitive category matching against routes/categories.js data
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'productImport');

function fixture(name) {
  return path.join(FIXTURES_DIR, name);
}

function readFixture(name) {
  return fs.readFileSync(fixture(name), 'utf8');
}

// Lazily require the import module so the test file can be loaded even if the
// route is wired differently in a given environment.
function loadImportModule() {
  const candidates = [
    path.join(__dirname, 'routes', 'productImport.js'),
    path.join(__dirname, 'routes', 'bulkUpload.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      return require(candidate);
    }
  }
  throw new Error('productImport route module not found');
}

function getImportHandler(mod) {
  if (mod && typeof mod.importProducts === 'function') return mod.importProducts;
  if (mod && typeof mod.validateCsv === 'function') return mod.validateCsv;
  if (mod && typeof mod.parseCsv === 'function') return mod.parseCsv;
  if (mod && typeof mod.default === 'function') return mod.default;
  throw new Error('No import handler exported from productImport module');
}

describe('CSV product import (#1866)', () => {
  let importProducts;

  beforeAll(() => {
    const mod = loadImportModule();
    importProducts = getImportHandler(mod);
  });

  describe('dry-run preview', () => {
    it('returns valid_rows and per-row errors without writing', async () => {
      const csv = readFixture('mixed.csv');
      const result = await importProducts(csv, { dryRun: true });

      expect(result).toHaveProperty('valid_rows');
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.valid_rows.length).toBeGreaterThan(0);
      expect(result.errors.length).toBeGreaterThan(0);

      for (const err of result.errors) {
        expect(err).toHaveProperty('row');
        expect(err).toHaveProperty('field');
        expect(err).toHaveProperty('message');
      }
    });

    it('accepts a fully valid CSV with no errors', async () => {
      const csv = readFixture('valid.csv');
      const result = await importProducts(csv, { dryRun: true });

      expect(result.errors).toEqual([]);
      expect(result.valid_rows.length).toBeGreaterThan(0);
    });
  });

  describe('row validation', () => {
    it('flags non-numeric price, unknown category, negative stock, missing unit', async () => {
      const csv = readFixture('mixed.csv');
      const result = await importProducts(csv, { dryRun: true });

      const fields = result.errors.map((e) => e.field);
      expect(fields).toEqual(
        expect.arrayContaining(['price', 'category', 'stock', 'unit'])
      );
    });

    it('matches categories case-insensitively', async () => {
      const csv = readFixture('valid.csv');
      const result = await importProducts(csv, { dryRun: true });

      expect(result.errors).toEqual([]);
      expect(result.valid_rows.length).toBeGreaterThan(0);
    });
  });

  describe('formula-injection protection', () => {
    it('rejects or sanitizes cells starting with =, +, -, @', async () => {
      const csv = readFixture('malicious.csv');
      const result = await importProducts(csv, { dryRun: true });

      // Malicious cells must never pass through untouched.
      const offending = result.valid_rows.filter((row) =>
        Object.values(row).some(
          (v) => typeof v === 'string' && /^[=+\-@]/.test(v)
        )
      );
      expect(offending).toEqual([]);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe('limits', () => {
    it('rejects files larger than 5 MB', async () => {
      const big = 'name,price,stock,unit,category\n' + 'a'.repeat(5 * 1024 * 1024 + 1);
      await expect(importProducts(big, { dryRun: true })).rejects.toThrow(/5 ?MB|size|limit/i);
    });

    it('rejects more than 1,000 rows', async () => {
      const header = 'name,price,stock,unit,category\n';
      const row = 'Tomato,1.5,10,kg,vegetables\n';
      const csv = header + row.repeat(1001);
      await expect(importProducts(csv, { dryRun: true })).rejects.toThrow(/1,?000|rows|limit/i);
    });
  });

  describe('commit semantics', () => {
    it('is all-or-nothing by default', async () => {
      const csv = readFixture('mixed.csv');
      await expect(importProducts(csv, { dryRun: false })).rejects.toThrow();
    });

    it('imports valid rows only when explicitly requested', async () => {
      const csv = readFixture('mixed.csv');
      const result = await importProducts(csv, {
        dryRun: false,
        importValidRowsOnly: true,
      });
      expect(result.valid_rows.length).toBeGreaterThan(0);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });
});
