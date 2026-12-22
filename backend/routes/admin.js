const express = require('express');
const router = express.Router();
const { authenticate, requireAdmin } = require('../middleware/auth');
const db = require('../db');
const { adminContractAlerts } = require('../services/alerts');
const escrowClient = require('../services/escrowClient');

// Ensure the escrow_discrepancies table exists (works on PostgreSQL and SQLite).
const ensureDiscrepanciesTable = async () => {
  const isPg = db.client && db.client.config && db.client.config.client === 'pg';
  if (isPg) {
    await db.raw(`
      CREATE TABLE IF NOT EXISTS escrow_discrepancies (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        db_state TEXT NOT NULL,
        chain_state TEXT NOT NULL,
        detected_at TIMESTAMP NOT NULL DEFAULT NOW(),
        resolved_at TIMESTAMP NULL
      )
    `);
  } else {
    await db.raw(`
      CREATE TABLE IF NOT EXISTS escrow_discrepancies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        db_state TEXT NOT NULL,
        chain_state TEXT NOT NULL,
        detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at DATETIME NULL
      )
    `);
  }
};

// GET /api/admin/escrow/discrepancies
router.get('/escrow/discrepancies', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const includeResolved = req.query.includeResolved === 'true';
    const rows = await db('escrow_discrepancies')
      .where((qb) => {
        if (!includeResolved) qb.whereNull('resolved_at');
      })
      .orderBy('detected_at', 'desc');
    res.json({ discrepancies: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load escrow discrepancies', detail: err.message });
  }
});

// POST /api/admin/escrow/discrepancies/:id/sync
// Safe direction only: sync DB to chain. Never mutate chain state from DB.
router.post('/escrow/discrepancies/:id/sync', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const discrepancy = await db('escrow_discrepancies').where({ id: req.params.id }).first();
    if (!discrepancy) return res.status(404).json({ error: 'Discrepancy not found' });
    if (discrepancy.resolved_at) return res.status(400).json({ error: 'Discrepancy already resolved' });

    const chainState = await escrowClient.getEscrowState(discrepancy.order_id);
    if (!chainState) {
      return res.status(409).json({ error: 'Unable to read on-chain escrow state; refusing to sync' });
    }

    // Only sync DB to chain when chain state is authoritative and differs.
    if (chainState === discrepancy.db_state) {
      await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
      return res.json({ synced: false, message: 'States already match' });
    }

    await db('orders').where({ id: discrepancy.order_id }).update({ escrow_state: chainState });
    await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
    res.json({ synced: true, order_id: discrepancy.order_id, db_state: chainState });
  } catch (err) {
    res.status(500).json({ error: 'Failed to sync discrepancy', detail: err.message });
  }
});

// POST /api/admin/escrow/discrepancies/:id/investigate
router.post('/escrow/discrepancies/:id/investigate', authenticate, requireAdmin, async (req, res) => {
  try {
    await ensureDiscrepanciesTable();
    const discrepancy = await db('escrow_discrepancies').where({ id: req.params.id }).first();
    if (!discrepancy) return res.status(404).json({ error: 'Discrepancy not found' });
    if (discrepancy.resolved_at) return res.status(400).json({ error: 'Discrepancy already resolved' });

    await db('escrow_discrepancies').where({ id: discrepancy.id }).update({ resolved_at: db.fn.now() });
    res.json({ investigated: true, id: discrepancy.id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark discrepancy investigated', detail: err.message });
  }
});

module.exports = router;
