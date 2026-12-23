/**
 * Real-database fixtures for product search, shared by the tests and
 * scripts/bench-product-search.js. Creates only the tables the product list
 * reads, with the pre-043 schema, then applies migration 043 on top.
 */
const fs = require('fs');
const path = require('path');
const { getMigrationFile } = require('../../src/db/migrationRunner');

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');
const MIGRATION = '043_products_full_text_search';

const baseSchema = (id, timestamp) => `
  CREATE TABLE users (
    id ${id}, name TEXT NOT NULL, latitude REAL, longitude REAL, farm_address TEXT
  );
  CREATE TABLE products (
    id ${id}, farmer_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL,
    description TEXT, category TEXT DEFAULT 'other', price REAL NOT NULL, quantity INTEGER NOT NULL,
    image_url TEXT, low_stock_threshold INTEGER DEFAULT 5, best_before DATE,
    available_from ${timestamp}, available_until ${timestamp},
    created_at ${timestamp} DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE reviews (
    id ${id}, product_id INTEGER NOT NULL REFERENCES products(id), rating INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'approved'
  );
  CREATE INDEX reviews_product ON reviews(product_id);
  CREATE TABLE categories (id ${id}, name TEXT, slug TEXT);
  CREATE TABLE product_categories (product_id INTEGER, category_id INTEGER);
`;

const readMigration = (file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');

function openSqlite() {
  const Database = require('better-sqlite3');
  const sqlite = new Database(':memory:');
  const db = {
    isPostgres: false,
    async query(sql, params = []) {
      const statement = sqlite.prepare(sql.replace(/\$\d+/g, '?'));
      if (statement.reader) return { rows: statement.all(...params) };
      return { rows: [], rowCount: statement.run(...params).changes };
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
    async close() {
      sqlite.close();
    },
  };
  sqlite.exec(baseSchema('INTEGER PRIMARY KEY AUTOINCREMENT', 'DATETIME'));
  return db;
}

/** Works in a throwaway schema, so it never touches existing tables. */
async function openPostgres(connectionString) {
  const { Pool } = require('pg');
  const schema = `product_search_${process.pid}_${Date.now()}`;
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA ${schema}`);
  const db = {
    isPostgres: true,
    query: (sql, params) => pool.query(sql, params),
    exec: (sql) => pool.query(sql),
    async close() {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    },
  };
  await db.exec(baseSchema('SERIAL PRIMARY KEY', 'TIMESTAMPTZ'));
  return db;
}

const migrate = (db) =>
  db.exec(
    fs.readFileSync(
      getMigrationFile(`${MIGRATION}.sql`, db.isPostgres ? 'postgres' : 'sqlite'),
      'utf8'
    )
  );

const rollback = (db) =>
  db.exec(readMigration(`${MIGRATION}.undo.${db.isPostgres ? 'postgres' : 'sql'}`));

const applyMigration026 = (db) => db.exec(readMigration('026_products_full_text_search.sql'));

module.exports = { openSqlite, openPostgres, migrate, rollback, applyMigration026 };
