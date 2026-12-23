const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const { s3Client, S3_BUCKET } = require('../config/storage');
const { authenticate } = require('../middleware/auth');
const { query } = require('../db');
const { submitEvidence } = require('../services/escrow');

const router = express.Router();

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Unsupported file type. Only images and PDFs are allowed.'));
    }
    cb(null, true);
  },
});

/**
 * POST /upload/evidence
 * Uploads a dispute evidence file to object storage, computes its SHA-256,
 * submits the hash on chain via escrow submit_evidence, and persists the
 * file URL, hash and tx hash on the dispute evidence row.
 */
router.post('/evidence', authenticate, upload.single('file'), async (req, res) => {
  try {
    const { disputeId } = req.body;
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }
    if (!disputeId) {
      return res.status(400).json({ error: 'disputeId is required' });
    }

    const disputeResult = await query(
      'SELECT id, order_id, status FROM disputes WHERE id = $1',
      [disputeId]
    );
    const dispute = disputeResult.rows[0];
    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found' });
    }

    const sha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const ext = req.file.originalname.split('.').pop() || 'bin';
    const key = `disputes/${disputeId}/${uuidv4()}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        Body: req.file.buffer,
        ContentType: req.file.mimetype,
      })
    );

    const fileUrl = `${process.env.S3_PUBLIC_URL || ''}/${key}`;

    const txHash = await submitEvidence(dispute.order_id, sha256);

    const insertResult = await query(
      `INSERT INTO dispute_evidence
         (dispute_id, uploaded_by, file_url, file_hash, tx_hash, mime_type, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       RETURNING id, dispute_id, file_url, file_hash, tx_hash, mime_type, created_at`,
      [disputeId, req.user.id, fileUrl, sha256, txHash, req.file.mimetype]
    );

    return res.status(201).json({
      evidence: insertResult.rows[0],
      fileUrl,
      hash: sha256,
      txHash,
    });
  } catch (err) {
    console.error('Evidence upload failed:', err);
    return res.status(500).json({ error: 'Failed to upload evidence' });
  }
});

module.exports = router;
