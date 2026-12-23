const db = require('../db');
const { sendEmail } = require('../services/email');
const logger = require('../utils/logger');

const FRESHNESS_ALERT_DAYS = parseInt(process.env.FRESHNESS_ALERT_DAYS, 10) || 3;
const FARMER_RESPONSE_SLA_HOURS = parseInt(process.env.DISPUTE_FARMER_RESPONSE_SLA_HOURS, 10) || 72;
const ADMIN_RESOLUTION_SLA_HOURS = parseInt(process.env.DISPUTE_ADMIN_RESOLUTION_SLA_HOURS, 10) || 168;

function todayUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function daysLeft(bestBefore) {
  const bb = new Date(bestBefore);
  const bbDay = new Date(Date.UTC(bb.getUTCFullYear(), bb.getUTCMonth(), bb.getUTCDate()));
  return Math.round((bbDay - todayUTC()) / 86400000);
}

async function fetchExpiringProducts() {
  const today = todayUTC();
  const horizon = new Date(today.getTime() + FRESHNESS_ALERT_DAYS * 86400000);
  const todayStr = today.toISOString().slice(0, 10);
  const horizonStr = horizon.toISOString().slice(0, 10);

  const sql = `
    SELECT p.id, p.name, p.best_before, p.farmer_id, p.quantity,
           u.email AS farmer_email, u.name AS farmer_name
    FROM products p
    JOIN users u ON u.id = p.farmer_id
    WHERE p.active = 1
      AND p.quantity > 0
      AND p.best_before IS NOT NULL
      AND p.best_before >= ?
      AND p.best_before <= ?
      AND p.freshness_alerted_at IS NULL
      AND (u.banned IS NULL OR u.banned = 0)
      AND (u.deactivated_at IS NULL)
    ORDER BY p.id
  `;

  return db.all(sql, [todayStr, horizonStr]);
}

async function markAlerted(productId) {
  await db.run(
    'UPDATE products SET freshness_alerted_at = CURRENT_TIMESTAMP WHERE id = ?',
    [productId]
  );
}

async function runFreshnessAlerts() {
  const products = await fetchExpiringProducts();
  let alerted = 0;

  for (const product of products) {
    try {
      const remaining = daysLeft(product.best_before);
      const when = remaining <= 0 ? 'today' : `in ${remaining} day${remaining === 1 ? '' : 's'}`;

      if (product.farmer_email) {
        await sendEmail({
          to: product.farmer_email,
          subject: `Freshness alert: ${product.name} expires ${when}`,
          text: `Hi ${product.farmer_name || 'there'},\n\nYour product "${product.name}" expires ${when}. Consider discounting it or removing it from sale.\n\n— The Farm Team`,
        });
      }

      await markAlerted(product.id);
      alerted += 1;
    } catch (err) {
      logger.error(`Freshness alert failed for product ${product.id}: ${err.message}`);
    }
  }

  return { alerted };
}

function computeDisputeSlaDeadlines(now = new Date()) {
  const farmerResponseDueAt = new Date(now.getTime() + FARMER_RESPONSE_SLA_HOURS * 3600000);
  const adminResolutionDueAt = new Date(now.getTime() + ADMIN_RESOLUTION_SLA_HOURS * 3600000);
  return { farmerResponseDueAt, adminResolutionDueAt };
}

async function fetchOverdueDisputes() {
  const nowIso = new Date().toISOString();
  const sql = `
    SELECT d.id, d.order_id, d.status, d.farmer_response_due_at, d.admin_resolution_due_at,
           d.escalated_at, d.farmer_responded_at,
           o.buyer_id, o.farmer_id,
           bf.email AS farmer_email, bf.name AS farmer_name,
           bu.email AS buyer_email, bu.name AS buyer_name
    FROM disputes d
    JOIN orders o ON o.id = d.order_id
    LEFT JOIN users bf ON bf.id = o.farmer_id
    LEFT JOIN users bu ON bu.id = o.buyer_id
    WHERE d.status IN ('open', 'under_review')
      AND d.escalated_at IS NULL
      AND (
        (d.farmer_response_due_at IS NOT NULL AND d.farmer_response_due_at <= ? AND d.farmer_responded_at IS NULL)
        OR (d.admin_resolution_due_at IS NOT NULL AND d.admin_resolution_due_at <= ?)
      )
    ORDER BY d.id
  `;
  return db.all(sql, [nowIso, nowIso]);
}

async function fetchAdminEmails() {
  const admins = await db.all(
    "SELECT email, name FROM users WHERE role = 'admin' AND (banned IS NULL OR banned = 0) AND deactivated_at IS NULL"
  );
  return admins.filter((a) => a.email);
}

async function markDisputeEscalated(disputeId) {
  await db.run(
    'UPDATE disputes SET escalated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [disputeId]
  );
}

async function runDisputeEscalations() {
  const disputes = await fetchOverdueDisputes();
  if (disputes.length === 0) return { escalated: 0 };

  const admins = await fetchAdminEmails();
  let escalated = 0;

  for (const dispute of disputes) {
    try {
      const farmerOverdue =
        dispute.farmer_response_due_at &&
        !dispute.farmer_responded_at &&
        new Date(dispute.farmer_response_due_at) <= new Date();
      const adminOverdue =
        dispute.admin_resolution_due_at &&
        new Date(dispute.admin_resolution_due_at) <= new Date();

      const reasons = [];
      if (farmerOverdue) reasons.push('farmer response overdue (eligible for buyer-favoured resolution)');
      if (adminOverdue) reasons.push('admin resolution overdue');
      const reasonText = reasons.join('; ');

      for (const admin of admins) {
        await sendEmail({
          to: admin.email,
          subject: `Dispute #${dispute.id} escalated: ${reasonText}`,
          text: `Hi ${admin.name || 'admin'},\n\nDispute #${dispute.id} on order #${dispute.order_id} has been escalated.\nReason: ${reasonText}.\n\nPlease review and resolve it.\n\n— The Farm Team`,
        });
      }

      await markDisputeEscalated(dispute.id);
      escalated += 1;
    } catch (err) {
      logger.error(`Dispute escalation failed for dispute ${dispute.id}: ${err.message}`);
    }
  }

  return { escalated };
}

module.exports = {
  runFreshnessAlerts,
  fetchExpiringProducts,
  daysLeft,
  computeDisputeSlaDeadlines,
  fetchOverdueDisputes,
  runDisputeEscalations,
};
