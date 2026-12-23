const express = require('express');
const crypto = require('crypto');
const path = require('path');
const router = express.Router();
const db = require('../db');
const { authenticate, authorize } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { uploadToStorage } = require('../services/storage');
const escrow = require('../services/escrow');
const { notifyAdmins } = require('../services/notifications');

const FARMER_RESPONSE_WINDOW_HOURS = 72;
const ADMIN_RESOLUTION_WINDOW_HOURS = 48;

function addHours(date, hours) {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// POST /orders/:id/dispute - open a dispute with optional evidence uploads
router.post(
  '/orders/:id/dispute',
  authenticate,
  upload.array('evidence', 5),
  async (req, res) => {
    const orderId = req.params.id;
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({ error: 'Dispute reason is required' });
    }

    try {
      const order = await db('orders').where({ id: orderId }).first();
      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      if (order.buyer_id !== req.user.id && order.farmer_id !== req.user.id) {
        return res.status(403).json({ error: 'Not authorized to dispute this order' });
      }

      const now = new Date();
      const farmerResponseDueAt = addHours(now, FARMER_RESPONSE_WINDOW_HOURS);
      const adminResolutionDueAt = addHours(now, ADMIN_RESOLUTION_WINDOW_HOURS);

      const [disputeId] = await db('disputes').insert({
        order_id: orderId,
        opened_by: req.user.id,
        reason,
        status: 'open',
        farmer_response_due_at: farmerResponseDueAt,
        admin_resolution_due_at: adminResolutionDueAt,
        created_at: now,
        updated_at: now,
      });

      const evidenceRows = [];
      const files = req.files || [];

      for (const file of files) {
        const ext = path.extname(file.originalname).toLowerCase();
        const allowed = ['.jpg', '.jpeg', '.png', '.pdf'];
        if (!allowed.includes(ext)) {
          return res.status(400).json({ error: `Unsupported evidence file type: ${ext}` });
        }

        const hash = sha256(file.buffer);
        const key = `disputes/${disputeId}/${Date.now()}-${file.originalname}`;
        const fileUrl = await uploadToStorage(key, file.buffer, file.mimetype);

        let txHash = null;
        try {
          txHash = await escrow.submitEvidence(orderId, hash);
        } catch (err) {
          // Evidence is still stored off-chain; record the failure for retry.
          txHash = null;
        }

        const [evidenceId] = await db('dispute_evidence').insert({
          dispute_id: disputeId,
          file_url: fileUrl,
          file_hash: hash,
          tx_hash: txHash,
          uploaded_by: req.user.id,
          created_at: now,
        });

        evidenceRows.push({
          id: evidenceId,
          file_url: fileUrl,
          file_hash: hash,
          tx_hash: txHash,
        });
      }

      await notifyAdmins({
        type: 'dispute_opened',
        disputeId,
        orderId,
        message: `Dispute opened on order ${orderId}`,
      });

      return res.status(201).json({
        dispute: {
          id: disputeId,
          order_id: orderId,
          status: 'open',
          farmer_response_due_at: farmerResponseDueAt,
          admin_resolution_due_at: adminResolutionDueAt,
        },
        evidence: evidenceRows,
      });
    } catch (err) {
      console.error('Error creating dispute:', err);
      return res.status(500).json({ error: 'Failed to create dispute' });
    }
  }
);

// GET /disputes/:id - fetch dispute with SLA flags
router.get('/disputes/:id', authenticate, async (req, res) => {
  try {
    const dispute = await db('disputes').where({ id: req.params.id }).first();
    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found' });
    }

    const evidence = await db('dispute_evidence').where({ dispute_id: dispute.id });
    const now = new Date();
    const farmerOverdue =
      dispute.status === 'open' &&
      dispute.farmer_response_due_at &&
      new Date(dispute.farmer_response_due_at) < now;

    return res.json({
      ...dispute,
      evidence,
      eligible_for_buyer_favoured_resolution: farmerOverdue,
    });
  } catch (err) {
    console.error('Error fetching dispute:', err);
    return res.status(500).json({ error: 'Failed to fetch dispute' });
  }
});

// POST /disputes/:id/respond - farmer responds to dispute
router.post('/disputes/:id/respond', authenticate, async (req, res) => {
  const { response } = req.body;
  if (!response) {
    return res.status(400).json({ error: 'Response is required' });
  }

  try {
    const dispute = await db('disputes').where({ id: req.params.id }).first();
    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found' });
    }

    const order = await db('orders').where({ id: dispute.order_id }).first();
    if (!order || order.farmer_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the farmer can respond to this dispute' });
    }

    await db('disputes')
      .where({ id: dispute.id })
      .update({
        farmer_response: response,
        farmer_responded_at: new Date(),
        status: 'awaiting_admin',
        updated_at: new Date(),
      });

    return res.json({ message: 'Response recorded' });
  } catch (err) {
    console.error('Error responding to dispute:', err);
    return res.status(500).json({ error: 'Failed to record response' });
  }
});

// POST /disputes/:id/resolve - admin resolves dispute on chain
router.post(
  '/disputes/:id/resolve',
  authenticate,
  authorize('admin'),
  async (req, res) => {
    const { buyer_bps } = req.body;

    if (typeof buyer_bps !== 'number' || buyer_bps < 0 || buyer_bps > 10000) {
      return res.status(400).json({ error: 'buyer_bps must be between 0 and 10000' });
    }

    try {
      const dispute = await db('disputes').where({ id: req.params.id }).first();
      if (!dispute) {
        return res.status(404).json({ error: 'Dispute not found' });
      }

      if (dispute.status === 'resolved') {
        return res.status(400).json({ error: 'Dispute already resolved' });
      }

      const txHash = await escrow.resolveDispute(dispute.order_id, buyer_bps);
      const now = new Date();

      await db('disputes')
        .where({ id: dispute.id })
        .update({
          status: 'resolved',
          resolution_buyer_bps: buyer_bps,
          resolution_tx_hash: txHash,
          resolved_by: req.user.id,
          resolved_at: now,
          updated_at: now,
        });

      await db('audit_logs').insert({
        action: 'dispute_resolved',
        actor_id: req.user.id,
        entity_type: 'dispute',
        entity_id: dispute.id,
        metadata: JSON.stringify({
          order_id: dispute.order_id,
          buyer_bps,
          tx_hash: txHash,
        }),
        created_at: now,
      });

      return res.json({
        message: 'Dispute resolved',
        buyer_bps,
        tx_hash: txHash,
      });
    } catch (err) {
      console.error('Error resolving dispute:', err);
      return res.status(500).json({ error: 'Failed to resolve dispute' });
    }
  }
);

module.exports = router;
