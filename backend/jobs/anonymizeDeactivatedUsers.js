const { Op } = require('sequelize');
const db = require('../models');
const logger = require('../utils/logger');
const { deleteObject } = require('../utils/objectStorage');
const { getAccountBalance, getMinimumReserve } = require('../utils/stellar');

const ANONYMIZED_NAME = 'Deleted User';
const ANONYMIZED_EMAIL = null;
const ANONYMIZED_PHONE = null;

/**
 * GDPR-style account deletion policy (see docs/data-retention-policy.md).
 *
 * - delete: addresses, push subscriptions, uploads (incl. object storage)
 * - anonymize: name/email/phone in users, reviews, messages
 * - retain: orders with pseudonymous IDs (accounting/legal obligation)
 *
 * Stellar accounts must be drained (withdraw or merge) before deletion;
 * deletion is blocked while the balance is above the minimum reserve.
 */

async function deleteUploads(userId) {
  const uploads = await db.Upload.findAll({ where: { userId } });
  for (const upload of uploads) {
    if (upload.storageKey) {
      try {
        await deleteObject(upload.storageKey);
      } catch (err) {
        logger.warn(`Failed to delete object storage key ${upload.storageKey}: ${err.message}`);
      }
    }
    await upload.destroy();
  }
}

async function anonymizeUser(user) {
  await user.update({
    name: ANONYMIZED_NAME,
    email: ANONYMIZED_EMAIL,
    phone: ANONYMIZED_PHONE,
    isAnonymized: true,
    anonymizedAt: new Date(),
  });
}

async function anonymizeReviews(userId) {
  await db.Review.update(
    { authorName: ANONYMIZED_NAME, authorEmail: ANONYMIZED_EMAIL },
    { where: { userId } }
  );
}

async function anonymizeMessages(userId) {
  await db.Message.update(
    { senderName: ANONYMIZED_NAME, senderEmail: ANONYMIZED_EMAIL, senderPhone: ANONYMIZED_PHONE },
    { where: { senderId: userId } }
  );
}

async function deleteAddresses(userId) {
  await db.Address.destroy({ where: { userId } });
}

async function deletePushSubscriptions(userId) {
  await db.PushSubscription.destroy({ where: { userId } });
}

async function assertStellarDrained(user) {
  if (!user.stellarPublicKey) return;
  const balance = await getAccountBalance(user.stellarPublicKey);
  const reserve = await getMinimumReserve(user.stellarPublicKey);
  if (balance > reserve) {
    const err = new Error(
      'Cannot delete account: Stellar account balance is above the minimum reserve. ' +
        'Please withdraw or merge the remaining funds first.'
    );
    err.code = 'STELLAR_BALANCE_ABOVE_RESERVE';
    err.status = 409;
    throw err;
  }
}

async function anonymizeDeactivatedUsers() {
  const users = await db.User.findAll({
    where: {
      deactivatedAt: { [Op.ne]: null },
      isAnonymized: { [Op.ne]: true },
    },
  });

  const results = { processed: 0, skipped: 0, errors: [] };

  for (const user of users) {
    try {
      await assertStellarDrained(user);

      await deleteAddresses(user.id);
      await deletePushSubscriptions(user.id);
      await deleteUploads(user.id);

      await anonymizeReviews(user.id);
      await anonymizeMessages(user.id);
      await anonymizeUser(user);

      // Orders are retained with pseudonymous IDs for accounting.
      results.processed += 1;
    } catch (err) {
      if (err.code === 'STELLAR_BALANCE_ABOVE_RESERVE') {
        results.skipped += 1;
        logger.warn(`Skipping anonymization for user ${user.id}: ${err.message}`);
      } else {
        results.errors.push({ userId: user.id, message: err.message });
        logger.error(`Failed to anonymize user ${user.id}: ${err.message}`);
      }
    }
  }

  return results;
}

module.exports = { anonymizeDeactivatedUsers, assertStellarDrained };
