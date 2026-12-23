const express = require('express');
const crypto = require('crypto');
const StellarSdk = require('@stellar/stellar-sdk');
const { WebAuth } = require('@stellar/stellar-sdk');
const { authenticateToken } = require('../middleware/auth');
const db = require('../db');

const router = express.Router();

const HOME_DOMAIN = process.env.HOME_DOMAIN || 'localhost';
const WEB_AUTH_DOMAIN = process.env.WEB_AUTH_DOMAIN || HOME_DOMAIN;
const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK === 'public'
    ? StellarSdk.Networks.PUBLIC
    : StellarSdk.Networks.TESTNET;
const SERVER_KEYPAIR = StellarSdk.Keypair.fromSecret(
  process.env.SIGNING_KEY || process.env.STELLAR_SIGNING_SECRET
);
const CHALLENGE_TTL_SECONDS = 300;

const challenges = new Map();

function pruneChallenges() {
  const now = Date.now();
  for (const [id, entry] of challenges.entries()) {
    if (entry.expiresAt <= now) challenges.delete(id);
  }
}

router.get('/sep10', (req, res) => {
  const { account } = req.query;
  if (!account || !StellarSdk.StrKey.isValidEd25519PublicKey(account)) {
    return res.status(400).json({ error: 'Invalid or missing account' });
  }

  pruneChallenges();

  try {
    const challenge = WebAuth.buildChallengeTx(
      SERVER_KEYPAIR,
      account,
      HOME_DOMAIN,
      CHALLENGE_TTL_SECONDS,
      NETWORK_PASSPHRASE,
      WEB_AUTH_DOMAIN
    );

    const tx = StellarSdk.TransactionBuilder.fromXDR(challenge, NETWORK_PASSPHRASE);
    const id = crypto.randomBytes(16).toString('hex');
    challenges.set(id, {
      challenge,
      account,
      expiresAt: Date.now() + CHALLENGE_TTL_SECONDS * 1000,
    });

    return res.json({
      challenge,
      network_passphrase: NETWORK_PASSPHRASE,
      id,
      expires_at: new Date(tx.timeBounds.maxTime * 1000).toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to build challenge' });
  }
});

router.post('/sep10', authenticateToken, async (req, res) => {
  const { transaction, id } = req.body || {};
  if (!transaction) {
    return res.status(400).json({ error: 'Missing signed transaction' });
  }

  pruneChallenges();

  let stored = id ? challenges.get(id) : null;
  if (!stored) {
    for (const entry of challenges.values()) {
      if (entry.challenge === transaction) {
        stored = entry;
        break;
      }
    }
  }
  if (!stored) {
    return res.status(400).json({ error: 'Unknown or expired challenge' });
  }

  try {
    const { tx, clientAccountID } = WebAuth.readChallengeTx(
      transaction,
      SERVER_KEYPAIR.publicKey(),
      NETWORK_PASSPHRASE,
      HOME_DOMAIN,
      WEB_AUTH_DOMAIN
    );

    if (clientAccountID !== stored.account) {
      return res.status(400).json({ error: 'Challenge account mismatch' });
    }

    WebAuth.verifyChallengeTxSigners(
      transaction,
      SERVER_KEYPAIR.publicKey(),
      NETWORK_PASSPHRASE,
      [clientAccountID],
      HOME_DOMAIN,
      WEB_AUTH_DOMAIN
    );

    challenges.delete(id || [...challenges.entries()].find(([, e]) => e === stored)?.[0]);

    const userId = req.user.id;
    await db.query(
      `INSERT INTO linked_wallets (user_id, stellar_address, linked_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id, stellar_address) DO NOTHING`,
      [userId, clientAccountID]
    );

    return res.json({
      account: clientAccountID,
      linked: true,
      user_id: userId,
    });
  } catch (err) {
    return res.status(400).json({ error: 'Invalid challenge signature' });
  }
});

module.exports = router;
