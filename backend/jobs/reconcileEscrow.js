const { sequelize, Order, EscrowDiscrepancy } = require('../models');
const { getEscrowState } = require('../services/escrowClient');
const { adminContractAlerts } = require('../services/adminContractAlerts');
const logger = require('../utils/logger');

const ADVISORY_LOCK_KEY = 1879;

async function acquireLock() {
  if (sequelize.getDialect() === 'sqlite') {
    return true;
  }
  const [rows] = await sequelize.query('SELECT pg_try_advisory_lock(:key) AS locked', {
    replacements: { key: ADVISORY_LOCK_KEY },
  });
  return Boolean(rows && rows[0] && rows[0].locked);
}

async function releaseLock() {
  if (sequelize.getDialect() === 'sqlite') {
    return;
  }
  await sequelize.query('SELECT pg_advisory_unlock(:key)', {
    replacements: { key: ADVISORY_LOCK_KEY },
  });
}

function normalizeChainState(state) {
  if (!state) return 'none';
  return String(state).toLowerCase();
}

async function recordDiscrepancy(orderId, dbState, chainState) {
  const existing = await EscrowDiscrepancy.findOne({
    where: { order_id: orderId, db_state: dbState, chain_state: chainState, resolved_at: null },
  });
  if (existing) {
    return existing;
  }
  const discrepancy = await EscrowDiscrepancy.create({
    order_id: orderId,
    db_state: dbState,
    chain_state: chainState,
    detected_at: new Date(),
    resolved_at: null,
  });
  try {
    await adminContractAlerts.notify({
      type: 'escrow_discrepancy',
      orderId,
      dbState,
      chainState,
      discrepancyId: discrepancy.id,
    });
  } catch (err) {
    logger.error('Failed to send admin alert for escrow discrepancy', { orderId, err });
  }
  return discrepancy;
}

async function reconcileEscrow() {
  const locked = await acquireLock();
  if (!locked) {
    logger.info('reconcileEscrow: could not acquire advisory lock, skipping');
    return;
  }
  try {
    const orders = await Order.findAll({
      where: { escrow_state: ['paid', 'held', 'released', 'refunded'] },
    });
    for (const order of orders) {
      const dbState = order.escrow_state;
      let chainState;
      try {
        chainState = normalizeChainState(await getEscrowState(order.id));
      } catch (err) {
        logger.error('reconcileEscrow: failed to fetch chain state', { orderId: order.id, err });
        continue;
      }
      if (dbState !== chainState) {
        await recordDiscrepancy(order.id, dbState, chainState);
      }
    }
  } finally {
    await releaseLock();
  }
}

module.exports = { reconcileEscrow, recordDiscrepancy };
