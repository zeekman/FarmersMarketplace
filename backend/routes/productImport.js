const express = require('express');
const router = express.Router();
const multer = require('multer');
const { validate } = require('../middleware/validate');
const { productSchema } = require('../schemas/product');
const { getCategories } = require('./categories');

const MAX_ROWS = 1000;
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

const FORMULA_PREFIXES = ['=', '+', '-', '@'];

function isFormulaCell(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trimStart();
  return FORMULA_PREFIXES.some((p) => trimmed.startsWith(p));
}

function sanitizeCell(value) {
  if (typeof value !== 'string') return value;
  if (isFormulaCell(value)) {
    return "'" + value;
  }
  return value;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

function buildCategoryLookup() {
  const categories = getCategories();
  const map = new Map();
  for (const cat of categories) {
    if (cat && cat.name) {
      map.set(String(cat.name).toLowerCase(), cat.name);
    }
  }
  return map;
}

function validateRow(rawRow, headerMap, categoryLookup) {
  const errors = [];
  const record = {};

  for (const [header, index] of headerMap.entries()) {
    const rawValue = rawRow[index] !== undefined ? rawRow[index] : '';
    if (isFormulaCell(rawValue)) {
      errors.push({
        field: header,
        message: `Cell value starts with a formula character and is not allowed`,
      });
      continue;
    }
    record[header] = sanitizeCell(rawValue);
  }

  // Normalize numeric fields
  if (record.price !== undefined && record.price !== '') {
    const num = Number(record.price);
    if (Number.isNaN(num)) {
      errors.push({ field: 'price', message: 'Price must be a number' });
    } else {
      record.price = num;
    }
  }

  if (record.stock !== undefined && record.stock !== '') {
    const num = Number(record.stock);
    if (Number.isNaN(num)) {
      errors.push({ field: 'stock', message: 'Stock must be a number' });
    } else if (num < 0) {
      errors.push({ field: 'stock', message: 'Stock cannot be negative' });
    } else {
      record.stock = num;
    }
  }

  // Case-insensitive category matching
  if (record.category !== undefined && record.category !== '') {
    const matched = categoryLookup.get(String(record.category).toLowerCase());
    if (!matched) {
      errors.push({ field: 'category', message: `Unknown category: ${record.category}` });
    } else {
      record.category = matched;
    }
  }

  // Validate against product schema
  const { error } = productSchema.validate(record, { abortEarly: false });
  if (error) {
    for (const detail of error.details) {
      const field = detail.path && detail.path.length ? detail.path.join('.') : 'row';
      // Avoid duplicate errors for fields already flagged
      if (!errors.some((e) => e.field === field)) {
        errors.push({ field, message: detail.message });
      }
    }
  }

  return { record, errors };
}

router.post('/import', upload.single('file'), async (req, res) => {
  try {
    const dryRun = req.query.dry_run === 'true' || req.query.dry_run === '1';
    const importValidOnly = req.query.import_valid_only === 'true' || req.query.import_valid_only === '1';

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    if (req.file.size > MAX_FILE_SIZE) {
      return res.status(413).json({ error: 'File exceeds 5 MB limit' });
    }

    const text = req.file.buffer.toString('utf8');
    const parsed = parseCsv(text);

    if (parsed.length === 0) {
      return res.status(400).json({ error: 'CSV file is empty' });
    }

    const header = parsed[0].map((h) => h.trim());
    const dataRows = parsed.slice(1);

    if (dataRows.length > MAX_ROWS) {
      return res.status(400).json({ error: `CSV exceeds maximum of ${MAX_ROWS} rows` });
    }

    const headerMap = new Map();
    header.forEach((h, i) => {
      if (h) headerMap.set(h, i);
    });

    const categoryLookup = buildCategoryLookup();
    const errors = [];
    const validRecords = [];

    dataRows.forEach((rawRow, idx) => {
      const rowNumber = idx + 2; // 1-based, accounting for header
      const { record, errors: rowErrors } = validateRow(rawRow, headerMap, categoryLookup);
      if (rowErrors.length > 0) {
        for (const err of rowErrors) {
          errors.push({ row: rowNumber, field: err.field, message: err.message });
        }
      } else {
        validRecords.push(record);
      }
    });

    if (dryRun) {
      return res.json({
        valid_rows: validRecords.length,
        errors,
      });
    }

    if (errors.length > 0 && !importValidOnly) {
      return res.status(400).json({
        error: 'Validation failed',
        valid_rows: validRecords.length,
        errors,
      });
    }

    // All-or-nothing transaction (or valid-rows-only when flag set)
    const Product = require('../models/Product');
    const session = await Product.startSession();
    try {
      await session.withTransaction(async () => {
        for (const record of validRecords) {
          await Product.create([record], { session });
        }
      });
    } finally {
      await session.endSession();
    }

    return res.json({
      imported: validRecords.length,
      valid_rows: validRecords.length,
      errors,
    });
  } catch (err) {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File exceeds 5 MB limit' });
    }
    return res.status(500).json({ error: err.message || 'Import failed' });
  }
});

module.exports = router;
