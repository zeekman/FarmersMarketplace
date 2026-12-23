/**
 * Cooperative multi-signature payment routes
 *
 * POST /api/cooperatives                       — create a cooperative
 * GET  /api/cooperatives                       — list cooperatives (see below)
 * POST /api/cooperatives/:id/multisig-setup    — configure signers + threshold
 * POST /api/cooperatives/:id/transactions      — initiate a pending transaction
 * POST /api/transactions/:id/sign              — member signs a pending transaction
 * GET  /api/cooperatives/:id/pending           — list pending transactions
 *
 * All on-chain cooperative release flows go through the escrow contract's
 * per-cooperative `set_coop` / `multisig_release` entry points (ADR-0001).
 * The deprecated standalone `contracts/cooperative` crate has been removed.
 */

const router = require('express').Router();
const StellarSdk = require('@stellar/stellar-sdk');
const db = require('../db/schema');
const auth = require('../middleware/auth');
const validate = require('../middleware/validate');
const { err } = require('../middleware/error');
const { createWallet, server, networkPassphrase } = require('../utils/stellar');
const { encrypt } = require('../utils/crypto');
const signerService = require('../services/signerService');
const logger = require('../logger');

const MULTISIG_THRESHOLD_XLM = 50; // payments above this require multi-sig
const TX_EXPIRY_HOURS = 24;

// POST /api/cooperatives — create a cooperative (farmer only)
router.post('/', auth, validate.cooperative, async (req, res) => {
  const { name } = req.body;
  if (!name) return err(res, 400, 'name is required', 'validation_error');

  const wallet = createWallet();
  const encryptedSecret = await encrypt(wallet.secretKey);
  const { rows } = await db.query(
    `INSERT INTO cooperatives (name, stellar_public_key, stellar_secret_key)
     VALUES ($1, $2, $3) RETURNING id`,
    [name, wallet.publicKey, encryptedSecret]
  );
  const coopId = rows[0].id;

  // Add creator as first member and admin
  await db.query(
    `INSERT INTO cooperative_members (cooperative_id, user_id, is_admin) VALUES ($1, $2, TRUE)`,
    [coopId, req.user.id]
  );

  res.status(201).json({ success: true, id: coopId, publicKey: wallet.publicKey });
});

// GET /api/cooperatives — list cooperatives
//   ?farmer_id=:id  → public route: cooperatives a specific farmer belongs to (buyer profile view)
//   (no query param) → authenticated: cooperatives the current user belongs to
router.get('/', async (req, res) => {
  const { farmer_id } = req.query;

  if (farmer_id) {
    // Public — no auth required; returns cooperative name + member count for the given farmer
    const fid = parseInt(farmer_id, 10);
    if (!fid || isNaN(fid)) return err(res, 400, 'Invalid farmer_id', 'validation_error');

    const { rows } = await db.query(
      `SELECT c.id, c.name, c.created_at,
              COUNT(cm2.user_id)::int AS member_count
       FROM cooperatives c
       JOIN cooperative_members cm  ON cm.cooperative_id  = c.id AND cm.user_id = $1
       JOIN cooperative_members cm2 ON cm2.cooperative_id = c.id
       GROUP BY c.id, c.name, c.created_at
       ORDER BY c.created_at DESC`,
      [fid]
    );
    return res.json({ success: true, data: rows });
  }

  // Authenticated: list cooperatives the current user belongs to
  if (!req.user) return err(res, 401, 'Unauthorized', 'unauthorized');
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.stellar_public_key, c.multisig_threshold, c.royalty_bps, c.created_at
     FROM cooperatives c
     JOIN cooperative_members cm ON cm.cooperative_id = c.id
     WHERE cm.user_id = $1
     ORDER BY c.created_at DESC`,
    [req.user.id]
  );
  res.json({ success: true, data: rows });
});

// POST /api/cooperatives/:id/multisig-setup — add signers and set threshold
// Body: { member_ids: [userId, ...], threshold: N }
router.post('/:id/multisig-setup', auth, validate.cooperativeMultisig, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { member_ids, threshold } = req.body;

  if (!Array.isArray(member_ids) || member_ids.length === 0) {
    return err(res, 400, 'member_ids array is required', 'validation_error');
  }
  if (!threshold || threshold < 1 || threshold > member_ids.length) {
    return err(
      res,
      400,
      `threshold must be between 1 and ${member_ids.length}`,
      'validation_error'
    );
  }

  // Only cooperative administrators may change signers or thresholds.
  const { rows: adminCheck } = await db.query(
    `SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2 AND is_admin = TRUE`,
    [coopId, req.user.id]
  );
  if (!adminCheck.length)
    return err(res, 403, 'Only cooperative admins may configure multisig', 'forbidden');

  const { rows: coopRows } = await db.query(
    `SELECT id, stellar_public_key FROM cooperatives WHERE id = $1`,
    [coopId]
  );
  if (!coopRows.length) return err(res, 404, 'Cooperative not found', 'not_found');

  const coop = coopRows[0];

  // Fetch member public keys
  const placeholders = member_ids.map((_, i) => `$${i + 1}`).join(',');
  const { rows: members } = await db.query(
    `SELECT id, stellar_public_key FROM users WHERE id IN (${placeholders})`,
    member_ids
  );

  // Add members to cooperative_members (upsert)
  for (const m of members) {
    await db.query(
      `INSERT INTO cooperative_members (cooperative_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (cooperative_id, user_id) DO NOTHING`,
      [coopId, m.id]
    );
  }

  // Configure Stellar multi-sig on the cooperative account
  try {
    await signerService.signAndSubmit({
      cooperativeId: coopId,
      userId: req.user.id,
      purpose: 'cooperative_multisig_setup',
      req,
      buildTx: async ({ publicKey }) => {
        const coopAccount = await server.loadAccount(publicKey);
        const txBuilder = new StellarSdk.TransactionBuilder(coopAccount, {
          fee: StellarSdk.BASE_FEE,
          networkPassphrase,
        });

        // Add each member as a signer with weight 1
        for (const m of members) {
          if (m.stellar_public_key && m.stellar_public_key !== publicKey) {
            txBuilder.addOperation(
              StellarSdk.Operation.setOptions({
                signer: { ed25519PublicKey: m.stellar_public_key, weight: 1 },
              })
            );
          }
        }

        // Set thresholds (low/med/high all = threshold)
        txBuilder.addOperation(
          StellarSdk.Operation.setOptions({
            lowThreshold: threshold,
            medThreshold: threshold,
            highThreshold: threshold,
            masterWeight: 1,
          })
        );

        return txBuilder.setTimeout(30).build();
      },
    });
  } catch (e) {
    // If account not funded yet, just save the config — Stellar setup will happen when funded
    logger.warn('[multisig-setup] Stellar setup skipped (account may not be funded)', {
      error: e.message,
    });
  }

  // Save threshold
  await db.query(`UPDATE cooperatives SET multisig_threshold = $1 WHERE id = $2`, [
    threshold,
    coopId,
  ]);

  res.json({ success: true, threshold, members: members.length });
});

// POST /api/cooperatives/:id/transactions — initiate a pending multi-sig transaction
// Body: { destination, amount, memo }
router.post('/:id/transactions', auth, validate.cooperativeTransaction, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { destination, memo } = req.body;
  const amount = parseFloat(req.body.amount);

  if (!destination || !amount || amount <= 0) {
    return err(res, 400, 'destination and amount are required', 'validation_error');
  }

  const { rows: memCheck } = await db.query(
    `SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2`,
    [coopId, req.user.id]
  );
  if (!memCheck.length) return err(res, 403, 'Not a member', 'forbidden');

  const { rows: coopRows } = await db.query(
    `SELECT id, stellar_public_key, multisig_threshold FROM cooperatives WHERE id = $1`,
    [coopId]
  );
  if (!coopRows.length) return err(res, 404, 'Cooperative not found', 'not_found');
  const coop = coopRows[0];

  // If amount is below threshold, pay directly
  if (amount <= MULTISIG_THRESHOLD_XLM) {
    const { sendPayment } = require('../utils/stellar');
    try {
      const { txHash } = await signerService.signAndSubmit({
        cooperativeId: coopId,
        userId: req.user.id,
        purpose: 'cooperative_direct_payment',
        req,
        buildTx: async ({ secretKey }) => {
          return sendPayment({
            senderSecret: secretKey,
            receiverPublicKey: destination,
            amount,
            memo,
          });
        },
      });
      return res.json({ success: true, direct: true, txHash });
    } catch (e) {
      return err(res, 502, e.message, 'payment_failed');
    }
  }

  // Build unsigned transaction XDR for multi-sig collection
  let xdr;
  try {
    const coopAccount = await server.loadAccount(coop.stellar_public_key);
    const tx = new StellarSdk.TransactionBuilder(coopAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase,
    })
      .addOperation(
        StellarSdk.Operation.payment({
          destination,
          asset: StellarSdk.Asset.native(),
          amount: amount.toFixed(7),
        })
      )
      .addMemo(StellarSdk.Memo.text(memo || 'CoopPayment'))
      .setTimeout(3600)
      .build();

    // Sign with initiator's key if available
    try {
      await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'cooperative_initiate_tx',
        req,
        buildTx: async ({ keypair }) => {
          if (keypair) tx.sign(keypair);
          return { hash: tx.hash().toString('hex') };
        },
      });
    } catch {
      // initiator may not have custodial key configured
    }

    xdr = tx.toXDR();
  } catch (e) {
    return err(res, 502, `Could not build transaction: ${e.message}`, 'stellar_error');
  }

  const expiresAt = new Date(Date.now() + TX_EXPIRY_HOURS * 3600 * 1000).toISOString();
  const initiatorSig = [req.user.id];

  const { rows } = await db.query(
    `INSERT INTO pending_transactions
       (cooperative_id, initiator_id, xdr, amount, destination, memo, signatures, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      coopId,
      req.user.id,
      xdr,
      amount,
      destination,
      memo || null,
      JSON.stringify(initiatorSig),
      expiresAt,
    ]
  );

  res
    .status(201)
    .json({ success: true, pendingTxId: rows[0].id, requiresSignatures: coop.multisig_threshold });
});

// POST /api/transactions/:id/sign — member signs a pending transaction
router.post('/transactions/:id/sign', auth, async (req, res) => {
  const txId = parseInt(req.params.id, 10);

  const { rows } = await db.query(
    `SELECT pt.*, c.multisig_threshold, c.stellar_public_key as coop_public_key
     FROM pending_transactions pt
     JOIN cooperatives c ON c.id = pt.cooperative_id
     WHERE pt.id = $1`,
    [txId]
  );
  if (!rows.length) return err(res, 404, 'Pending transaction not found', 'not_found');
  const ptx = rows[0];

  if (ptx.status !== 'pending')
    return err(res, 400, `Transaction is ${ptx.status}`, 'invalid_state');
  if (new Date(ptx.expires_at) < new Date()) {
    await db.query(`UPDATE pending_transactions SET status = 'expired' WHERE id = $1`, [txId]);
    return err(res, 400, 'Transaction has expired', 'expired');
  }

  // Verify caller is a member
  const { rows: memCheck } = await db.query(
    `SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2`,
    [ptx.cooperative_id, req.user.id]
  );
  if (!memCheck.length) return err(res, 403, 'Not a member', 'forbidden');

  const signatures = JSON.parse(ptx.signatures || '[]');
  if (signatures.includes(req.user.id)) {
    return err(res, 400, 'Already signed', 'already_signed');
  }

  // Add signature to XDR — either a client-supplied ed25519 signature over the
  // transaction hash (Freighter) or the member's custodial key.
  let tx;
  try {
    tx = new StellarSdk.Transaction(ptx.xdr, networkPassphrase);
    const { signature, public_key: publicKey } = req.body || {};
    if (signature) {
      const { rows: pkRows } = await db.query(`SELECT stellar_public_key FROM users WHERE id = $1`, [req.user.id]);
      if (!publicKey || pkRows[0]?.stellar_public_key !== publicKey) {
        return err(res, 400, 'Signing key does not match your account', 'sign_error');
      }
      const sigBuf = Buffer.from(signature, /^[0-9a-f]+$/i.test(signature) ? 'hex' : 'base64');
      if (!StellarSdk.Keypair.fromPublicKey(publicKey).verify(tx.hash(), sigBuf)) {
        return err(res, 400, 'Signature does not match the transaction payload', 'sign_error');
      }
      tx.addSignature(publicKey, sigBuf.toString('base64'));
    } else {
      await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'cooperative_sign_pending_tx',
        req,
        buildTx: async ({ keypair }) => {
          if (!keypair) throw new Error('No Stellar key');
          tx.sign(keypair);
          return { hash: tx.hash().toString('hex') };
        },
      });
    }
  } catch (e) {
    return err(res, 400, `Could not sign: ${e.message}`, 'sign_error');
  }

  signatures.push(req.user.id);
  const newXdr = tx.toXDR();

  await db.query(`UPDATE pending_transactions SET signatures = $1, xdr = $2 WHERE id = $3`, [
    JSON.stringify(signatures),
    newXdr,
    txId,
  ]);

  res.json({
    success: true,
    submitted: false,
    signaturesCollected: signatures.length,
    required: ptx.multisig_threshold,
    thresholdMet: signatures.length >= ptx.multisig_threshold,
  });
});

// POST /api/cooperatives/transactions/:id/submit — any member submits once the
// signature threshold is met (FE-30).
router.post('/transactions/:id/submit', auth, async (req, res) => {
  const txId = parseInt(req.params.id, 10);
  const { rows } = await db.query(
    `SELECT pt.*, c.multisig_threshold
     FROM pending_transactions pt
     JOIN cooperatives c ON c.id = pt.cooperative_id
     WHERE pt.id = $1`,
    [txId]
  );
  if (!rows.length) return err(res, 404, 'Pending transaction not found', 'not_found');
  const ptx = rows[0];
  if (ptx.status !== 'pending') return err(res, 400, `Transaction is ${ptx.status}`, 'invalid_state');

  const { rows: memCheck } = await db.query(
    `SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2`,
    [ptx.cooperative_id, req.user.id]
  );
  if (!memCheck.length) return err(res, 403, 'Not a member', 'forbidden');

  if (!ptx.multisig_threshold) return err(res, 400, 'CoopNotConfigured', 'CoopNotConfigured');
  const signatures = JSON.parse(ptx.signatures || '[]');
  if (signatures.length < ptx.multisig_threshold) {
    return err(res, 400, 'NotEnoughSignatures', 'NotEnoughSignatures');
  }

  try {
    const tx = new StellarSdk.Transaction(ptx.xdr, networkPassphrase);
    const result = await server.submitTransaction(tx);
    await db.query(`UPDATE pending_transactions SET status = 'submitted' WHERE id = $1`, [txId]);
    res.json({ success: true, submitted: true, txHash: result.hash });
  } catch (e) {
    err(res, 502, `Submission failed: ${e.message}`, 'submit_failed');
  }
});

// POST /api/cooperatives/:id/join — farmer joins a cooperative
router.post('/:id/join', auth, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { rows: coopRows } = await db.query('SELECT id FROM cooperatives WHERE id = $1', [coopId]);
  if (!coopRows.length) return err(res, 404, 'Cooperative not found', 'not_found');

  const { rows: existing } = await db.query(
    'SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2',
    [coopId, req.user.id]
  );
  if (existing.length) return err(res, 409, 'Already a member', 'already_member');

  await db.query('INSERT INTO cooperative_members (cooperative_id, user_id) VALUES ($1, $2)', [
    coopId,
    req.user.id,
  ]);
  res.status(201).json({ success: true });
});

// POST /api/cooperatives/:id/leave — farmer leaves a cooperative
router.post('/:id/leave', auth, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { rows: memRows } = await db.query(
    'SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2',
    [coopId, req.user.id]
  );
  if (!memRows.length) return err(res, 404, 'Not a member', 'not_found');

  // Check if farmer is the last admin
  const { rows: adminRows } = await db.query(
    'SELECT user_id FROM cooperative_members WHERE cooperative_id = $1 AND is_admin = TRUE',
    [coopId]
  );
  const adminIds = adminRows.map((r) => r.user_id);
  if (adminIds.length === 1 && adminIds[0] === req.user.id)
    return err(res, 400, 'Transfer admin role before leaving.', 'last_admin');

  await db.query('DELETE FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2', [
    coopId,
    req.user.id,
  ]);
  res.json({ success: true });
});

// PATCH /api/cooperatives/:id/royalty — set cooperative royalty rate (admin-only)
// Body: { royalty_bps: N }  where N is 0–2000 (max 20%)
router.patch('/:id/royalty', auth, validate.cooperativeRoyalty, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { royalty_bps } = req.body;

  if (
    royalty_bps == null ||
    typeof royalty_bps !== 'number' ||
    !Number.isInteger(royalty_bps) ||
    royalty_bps < 0 ||
    royalty_bps > 2000
  ) {
    return err(res, 400, 'royalty_bps must be an integer between 0 and 2000', 'validation_error');
  }

  // Only cooperative admins may change the royalty rate.
  const { rows: callerRows } = await db.query(
    'SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2 AND is_admin = TRUE',
    [coopId, req.user.id]
  );
  if (!callerRows.length)
    return err(res, 403, 'Only cooperative admins can set royalty rate', 'forbidden');

  const { rows: coopRows } = await db.query('SELECT id FROM cooperatives WHERE id = $1', [coopId]);
  if (!coopRows.length) return err(res, 404, 'Cooperative not found', 'not_found');

  await db.query('UPDATE cooperatives SET royalty_bps = $1 WHERE id = $2', [royalty_bps, coopId]);
  res.json({ success: true, royalty_bps });
});

// PATCH /api/cooperatives/:id/admin — transfer admin role
router.patch('/:id/admin', auth, validate.cooperativeAdmin, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const { new_admin_id } = req.body;
  if (!new_admin_id) return err(res, 400, 'new_admin_id is required', 'validation_error');

  // Verify caller is admin
  const { rows: callerRows } = await db.query(
    'SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2 AND is_admin = TRUE',
    [coopId, req.user.id]
  );
  if (!callerRows.length) return err(res, 403, 'Only admins can transfer admin role', 'forbidden');

  // Verify target is a member
  const { rows: targetRows } = await db.query(
    'SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2',
    [coopId, new_admin_id]
  );
  if (!targetRows.length) return err(res, 404, 'Target user is not a member', 'not_found');

  await db.query(
    'UPDATE cooperative_members SET is_admin = FALSE WHERE cooperative_id = $1 AND user_id = $2',
    [coopId, req.user.id]
  );
  await db.query(
    'UPDATE cooperative_members SET is_admin = TRUE WHERE cooperative_id = $1 AND user_id = $2',
    [coopId, new_admin_id]
  );
  res.json({ success: true });
});

// GET /api/cooperatives/:id/products — all products from member farmers, paginated
router.get('/:id/products', async (req, res) => {
  const coopId = parseInt(req.params.id, 10);
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;

  const { rows: coopRows } = await db.query('SELECT id FROM cooperatives WHERE id = $1', [coopId]);
  if (!coopRows.length) return err(res, 404, 'Cooperative not found', 'not_found');

  const { rows } = await db.query(
    `SELECT p.*, u.name as farmer_name
     FROM products p
     JOIN users u ON p.farmer_id = u.id
     WHERE p.farmer_id IN (
       SELECT user_id FROM cooperative_members WHERE cooperative_id = $1
     )
     ORDER BY p.created_at DESC
     LIMIT $2 OFFSET $3`,
    [coopId, limit, offset]
  );

  const { rows: countRows } = await db.query(
    `SELECT COUNT(*)::int as total FROM products p
     WHERE p.farmer_id IN (SELECT user_id FROM cooperative_members WHERE cooperative_id = $1)`,
    [coopId]
  );

  res.json({ success: true, data: rows, total: countRows[0].total, page, limit });
});

// GET /api/cooperatives/:id/pending — list pending transactions for a cooperative
router.get('/:id/pending', auth, async (req, res) => {
  const coopId = parseInt(req.params.id, 10);

  const { rows: memCheck } = await db.query(
    `SELECT 1 FROM cooperative_members WHERE cooperative_id = $1 AND user_id = $2`,
    [coopId, req.user.id]
  );
  if (!memCheck.length) return err(res, 403, 'Not a member', 'forbidden');

  // Auto-expire old transactions
  await db.query(
    `UPDATE pending_transactions SET status = 'expired'
     WHERE cooperative_id = $1 AND status = 'pending' AND expires_at < CURRENT_TIMESTAMP`,
    [coopId]
  );

  const { rows } = await db.query(
    `SELECT id, initiator_id, amount, destination, memo, signatures, status, expires_at, created_at
     FROM pending_transactions
     WHERE cooperative_id = $1
     ORDER BY created_at DESC
     LIMIT 20`,
    [coopId]
  );

  const { rows: coopRows } = await db.query(
    `SELECT multisig_threshold FROM cooperatives WHERE id = $1`,
    [coopId]
  );
  const { rows: members } = await db.query(
    `SELECT u.id, u.name, u.stellar_public_key
     FROM cooperative_members cm JOIN users u ON u.id = cm.user_id
     WHERE cm.cooperative_id = $1`,
    [coopId]
  );
  const threshold = Number(coopRows[0]?.multisig_threshold) || null;

  const { rows: xdrRows } = await db.query(
    `SELECT id, xdr FROM pending_transactions WHERE cooperative_id = $1 AND status = 'pending'`,
    [coopId]
  );
  const payloadById = new Map();
  for (const x of xdrRows) {
    try {
      // The exact payload each signer signs: the transaction hash for this network.
      payloadById.set(x.id, new StellarSdk.Transaction(x.xdr, networkPassphrase).hash().toString('hex'));
    } catch {
      payloadById.set(x.id, null);
    }
  }

  const data = rows.map((r) => {
    const signatures = JSON.parse(r.signatures || '[]');
    return {
      ...r,
      signatures,
      alreadySigned: signatures.includes(req.user.id),
      threshold,
      members: members.map((m) => ({ ...m, signed: signatures.includes(m.id) })),
      payload_hex: payloadById.get(r.id) || null,
    };
  });

  res.json({ success: true, data });
});

module.exports = router;