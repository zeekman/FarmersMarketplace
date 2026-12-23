const express = require('express');
const router = express.Router();
const multer = require('multer');
const { validate } = require('../middleware/validate');
const { productSchema } = require('../schemas/product');
const Product = require('../models/Product');
const Category = require('../models/Category');
const { authenticate, authorize } = require('../middleware/auth');

const MAX_ROWS = 1000;
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

const FORMULA_PREFIXES = ['=', '+', '-', '@'];

function isFormulaInjection(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trimStart();
  return FORMULA_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function sanitizeCell(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (FORMULA_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return `'${trimmed}`;
  }
  return trimmed;
}

function parseCsv(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return { headers: [], rows: [] };

  const parseLine = (line) => {
    const cells = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cells.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current);
    return cells;
  };

  const headers = parseLine(lines[0]).map((h) => h.trim().toLowerCase());
  const rows = lines.slice(1).map((line, idx) => {
    const cells = parseLine(line);
    const row = {};
    headers.forEach((header, i) => {
      row[header] = cells[i] !== undefined ? cells[i] : '';
    });
    return { rowNumber: idx + 2, data: row };
  });

  return { headers, rows };
}

async function buildCategoryLookup() {
  const categories = await Category.find({}).lean();
  const lookup = new Map();
  categories.forEach((cat) => {
    if (cat.name) lookup.set(String(cat.name).toLowerCase(), cat._id);
    if (cat.slug) lookup.set(String(cat.slug).toLowerCase(), cat._id);
  });
  return lookup;
}

function validateRow(data, categoryLookup) {
  const errors = [];
  const normalized = {};

  const fields = ['name', 'description', 'price', 'stock', 'unit', 'category'];
  fields.forEach((field) => {
    if (data[field] !== undefined) {
      const raw = data[field];
      if (isFormulaInjection(raw)) {
        errors.push({ field, message: `Value for ${field} contains a disallowed formula prefix` });
      }
      normalized[field] = sanitizeCell(raw);
    }
  });

  if (normalized.price !== undefined && normalized.price !== '') {
    const priceNum = Number(normalized.price);
    if (Number.isNaN(priceNum)) {
      errors.push({ field: 'price', message: 'Price must be a number' });
    } else {
      normalized.price = priceNum;
    }
  }

  if (normalized.stock !== undefined && normalized.stock !== '') {
    const stockNum = Number(normalized.stock);
    if (Number.isNaN(stockNum)) {
      errors.push({ field: 'stock', message: 'Stock must be a number' });
    } else if (stockNum < 0) {
      errors.push({ field: 'stock', message: 'Stock cannot be negative' });
    } else {
      normalized.stock = stockNum;
    }
  }

  if (normalized.category !== undefined && normalized.category !== '') {
    const key = String(normalized.category).toLowerCase();
    if (!categoryLookup.has(key)) {
      errors.push({ field: 'category', message: `Unknown category: ${normalized.category}` });
    } else {
      normalized.category = categoryLookup.get(key);
    }
  }

  const { error } = productSchema.validate(normalized, { abortEarly: false });
  if (error) {
    error.details.forEach((detail) => {
      const field = detail.path && detail.path[0] ? detail.path[0] : 'row';
      if (!errors.some((e) => e.field === field)) {
        errors.push({ field, message: detail.message });
      }
    });
  }

  return { normalized, errors };
}

router.post(
  '/import',
  authenticate,
  authorize('farmer', 'admin'),
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'CSV file is required' });
      }

      const dryRun = req.query.dry_run === 'true' || req.query.dry_run === '1';
      const importValidOnly = req.query.import_valid_only === 'true' || req.query.import_valid_only === '1';

      const csvText = req.file.buffer.toString('utf8');
      const { rows } = parseCsv(csvText);

      if (rows.length > MAX_ROWS) {
        return res.status(400).json({ error: `CSV exceeds maximum of ${MAX_ROWS} rows` });
      }

      const categoryLookup = await buildCategoryLookup();
      const errors = [];
      const validRows = [];

      rows.forEach(({ rowNumber, data }) => {
        const { normalized, errors: rowErrors } = validateRow(data, categoryLookup);
        if (rowErrors.length > 0) {
          rowErrors.forEach((err) => {
            errors.push({ row: rowNumber, field: err.field, message: err.message });
          });
        } else {
          validRows.push(normalized);
        }
      });

      if (dryRun) {
        return res.json({ valid_rows: validRows.length, errors });
      }

      if (errors.length > 0 && !importValidOnly) {
        return res.status(400).json({ valid_rows: validRows.length, errors });
      }

      if (validRows.length === 0) {
        return res.status(400).json({ valid_rows: 0, errors });
      }

      const session = await Product.startSession();
      try {
        await session.withTransaction(async () => {
          await Product.insertMany(
            validRows.map((row) => ({ ...row, farmer: req.user._id })),
            { session }
          );
        });
      } finally {
        await session.endSession();
      }

      return res.status(201).json({ imported: validRows.length, errors });
    } catch (err) {
      if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'CSV file exceeds 5 MB limit' });
      }
      return res.status(500).json({ error: 'Failed to import products', details: err.message });
    }
  }
);

module.exports = router;
