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
const router = express.Router();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../db');
const { authenticate } = require('../middleware/auth');
const { sendEmail } = require('../services/email');
const { deleteObject } = require('../services/storage');
const { getAccountBalance, MINIMUM_RESERVE } = require('../services/stellar');

const ANONYMIZED_NAME = 'Deleted User';
const ANONYMIZED_EMAIL_PREFIX = 'deleted-';
const ANONYMIZED_PHONE = null;

function anonymizedEmail(userId) {
  return `${ANONYMIZED_EMAIL_PREFIX}${userId}@anonymized.invalid`;
}

/**
 * Check whether a user's Stellar account balance is above the minimum reserve.
 * Deletion must be blocked while funds remain above the reserve so the user can
 * withdraw or merge them first.
 */
async function assertStellarBalanceWithdrawable(userId) {
  const account = await db('stellar_accounts').where({ user_id: userId }).first();
  if (!account || !account.public_key) {
    return;
  }
  const balance = await getAccountBalance(account.public_key);
  if (balance > MINIMUM_RESERVE) {
    const err = new Error(
      'Cannot delete account: Stellar account balance is above the minimum reserve. ' +
        'Please withdraw or merge your funds before deleting your account.'
    );
    err.status = 409;
    err.code = 'STELLAR_BALANCE_ABOVE_RESERVE';
    throw err;
  }
}

/**
 * Execute the GDPR-style deletion policy for a single user.
 * See docs/data-retention-policy.md for the full data map.
 */
async function anonymizeUser(userId) {
  const user = await db('users').where({ id: userId }).first();
  if (!user) {
    return;
  }

  // Send deletion confirmation email BEFORE anonymization.
  if (user.email) {
    await sendEmail({
      to: user.email,
      subject: 'Your account has been deleted',
      text: 'Your account and personal data have been deleted in accordance with our data retention policy.',
    });
  }

  // Delete addresses.
  await db('addresses').where({ user_id: userId }).del();

  // Delete push subscriptions.
  await db('push_subscriptions').where({ user_id: userId }).del();

  // Delete uploads (DB rows + object storage objects).
  const uploads = await db('uploads').where({ user_id: userId }).select('id', 'storage_key');
  for (const upload of uploads) {
    if (upload.storage_key) {
      await deleteObject(upload.storage_key);
    }
  }
  await db('uploads').where({ user_id: userId }).del();

  // Anonymize reviews.
  await db('reviews')
    .where({ user_id: userId })
    .update({
      author_name: ANONYMIZED_NAME,
      author_email: anonymizedEmail(userId),
    });

  // Anonymize messages.
  await db('messages')
    .where({ user_id: userId })
    .update({
      sender_name: ANONYMIZED_NAME,
      sender_email: anonymizedEmail(userId),
      sender_phone: ANONYMIZED_PHONE,
    });

  // Anonymize notification history.
  await db('notification_history')
    .where({ user_id: userId })
    .update({
      recipient_email: anonymizedEmail(userId),
      recipient_phone: ANONYMIZED_PHONE,
    });

  // Anonymize audit logs (retain event + timestamp for legal compliance).
  await db('audit_logs')
    .where({ user_id: userId })
    .update({
      actor_email: anonymizedEmail(userId),
      actor_ip: null,
    });

  // Retain orders with pseudonymous user_id; null shipping address reference.
  await db('orders').where({ user_id: userId }).update({ shipping_address_id: null });

  // Anonymize the user record itself.
  await db('users')
    .where({ id: userId })
    .update({
      name: ANONYMIZED_NAME,
      email: anonymizedEmail(userId),
      phone: ANONYMIZED_PHONE,
      password_hash: null,
      refresh_token: null,
      reset_token: null,
      deactivated_at: db.fn.now(),
    });
}

/**
 * Job: anonymize all deactivated users that have not yet been anonymized.
 */
async function anonymizeDeactivatedUsers() {
  const users = await db('users')
    .whereNotNull('deactivated_at')
    .andWhereNot('email', 'like', `${ANONYMIZED_EMAIL_PREFIX}%`)
    .select('id');

  for (const user of users) {
    await anonymizeUser(user.id);
  }

  return users.length;
}

router.post('/register', async (req, res) => {
  const { name, email, phone, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  const existing = await db('users').where({ email }).first();
  if (existing) {
    return res.status(409).json({ error: 'Email already registered' });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const [id] = await db('users').insert({
    name,
    email,
    phone,
    password_hash: passwordHash,
  });
  const token = jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '7d' });
  res.status(201).json({ id, token });
});

router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const user = await db('users').where({ email }).first();
  if (!user || !user.password_hash) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
  res.json({ id: user.id, token });
});

router.delete('/account', authenticate, async (req, res) => {
  const userId = req.user.id;
  try {
    await assertStellarBalanceWithdrawable(userId);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code });
  }
  await anonymizeUser(userId);
  res.json({ message: 'Account deleted' });
});

router.post('/account/deletion-request', authenticate, async (req, res) => {
  const userId = req.user.id;
  try {
    await assertStellarBalanceWithdrawable(userId);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code });
  }
  await db('users').where({ id: userId }).update({ deactivated_at: db.fn.now() });
  res.json({ message: 'Deletion request received' });
});

module.exports = router;
module.exports.anonymizeDeactivatedUsers = anonymizeDeactivatedUsers;
module.exports.anonymizeUser = anonymizeUser;
module.exports.assertStellarBalanceWithdrawable = assertStellarBalanceWithdrawable;
