'use strict';

/**
 * Payment confirmation job.
 *
 * Primary path: Horizon SSE payments stream for the platform/escrow receiving
 * accounts (only opened by the jobs leader, RUN_JOBS=true). Incoming payments
 * are matched to pending orders by memo or payment-link ID and confirmed
 * immediately. A persisted paging token lets restarts resume where we left off.
 *
 * Fallback path: the original polling loop, kept as a reconciliation sweep at a
 * reduced frequency.
 */

const { Horizon } = require('@stellar/stellar-sdk');
const db = require('../db');
const logger = require('../utils/logger');

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
const RECEIVING_ACCOUNTS = (process.env.PAYMENT_RECEIVING_ACCOUNTS || '')
  .split(',')
  .map((a) => a.trim())
  .filter(Boolean);

// Polling is now only a reconciliation fallback, so run it less often.
const POLL_INTERVAL_MS = Number(process.env.PAYMENT_POLL_INTERVAL_MS || 5 * 60 * 1000);
const STREAM_RECONNECT_BASE_MS = Number(process.env.STREAM_RECONNECT_BASE_MS || 1000);
const STREAM_RECONNECT_MAX_MS = Number(process.env.STREAM_RECONNECT_MAX_MS || 60 * 1000);

const server = new Horizon.Server(HORIZON_URL);

// Stream health, surfaced via /health/details.
const streamHealth = {
  enabled: false,
  connected: false,
  accounts: RECEIVING_ACCOUNTS.length,
  lastEventAt: null,
  lastError: null,
  reconnects: 0,
};

let pollTimer = null;
let streamClosers = [];
let reconnectTimers = [];
let stopping = false;

function getStreamHealth() {
  return { ...streamHealth };
}

async function getPagingToken(account) {
  const row = await db('payment_stream_cursors').where({ account }).first();
  return row ? row.paging_token : 'now';
}

async function savePagingToken(account, token) {
  await db('payment_stream_cursors')
    .insert({ account, paging_token: token, updated_at: new Date() })
    .onConflict('account')
    .merge({ paging_token: token, updated_at: new Date() });
}

/**
 * Match an incoming payment to a pending order by memo or payment-link ID and
 * confirm it immediately. Returns true when an order was confirmed.
 */
async function confirmMatchingOrder(payment) {
  const memo = payment.memo || payment.memo_type === 'text' ? payment.memo : null;
  const paymentLinkId = payment.payment_link_id || null;

  let order = null;
  if (paymentLinkId) {
    order = await db('orders')
      .where({ payment_link_id: paymentLinkId, status: 'pending' })
      .first();
  }
  if (!order && memo) {
    order = await db('orders')
      .where({ payment_memo: memo, status: 'pending' })
      .first();
  }
  if (!order) return false;

  // Idempotency: ignore duplicate events for an already-confirmed order.
  const updated = await db('orders')
    .where({ id: order.id, status: 'pending' })
    .update({
      status: 'confirmed',
      confirmed_at: new Date(),
      payment_tx_hash: payment.transaction_hash || null,
    });

  if (updated) {
    logger.info('Payment confirmed via Horizon stream', {
      orderId: order.id,
      txHash: payment.transaction_hash,
    });
  }
  return updated > 0;
}

async function handlePayment(account, payment) {
  streamHealth.lastEventAt = new Date().toISOString();
  try {
    await confirmMatchingOrder(payment);
  } catch (err) {
    logger.error('Failed to confirm payment from stream', { err: err.message });
  }
  if (payment.paging_token) {
    try {
      await savePagingToken(account, payment.paging_token);
    } catch (err) {
      logger.error('Failed to persist paging token', { err: err.message });
    }
  }
}

function openStream(account, attempt = 0) {
  if (stopping) return;

  getPagingToken(account)
    .then((cursor) => {
      if (stopping) return;
      const close = server
        .payments()
        .forAccount(account)
        .cursor(cursor)
        .stream({
          onmessage: (payment) => handlePayment(account, payment),
          onerror: (err) => {
            streamHealth.connected = false;
            streamHealth.lastError = err && err.message ? err.message : String(err);
            logger.warn('Horizon payments stream error', { account, err: streamHealth.lastError });
            scheduleReconnect(account, attempt + 1);
          },
        });

      streamHealth.connected = true;
      streamHealth.lastError = null;
      streamClosers.push(close);
    })
    .catch((err) => {
      streamHealth.connected = false;
      streamHealth.lastError = err.message;
      scheduleReconnect(account, attempt + 1);
    });
}

function scheduleReconnect(account, attempt) {
  if (stopping) return;
  const delay = Math.min(
    STREAM_RECONNECT_BASE_MS * Math.pow(2, attempt - 1),
    STREAM_RECONNECT_MAX_MS
  );
  streamHealth.reconnects += 1;
  const timer = setTimeout(() => openStream(account, attempt), delay);
  reconnectTimers.push(timer);
}

function startStreams() {
  if (process.env.RUN_JOBS !== 'true') {
    logger.info('Not jobs leader; skipping Horizon payments stream');
    return;
  }
  if (RECEIVING_ACCOUNTS.length === 0) {
    logger.warn('No PAYMENT_RECEIVING_ACCOUNTS configured; skipping Horizon stream');
    return;
  }
  streamHealth.enabled = true;
  RECEIVING_ACCOUNTS.forEach((account) => openStream(account));
}

/**
 * Reconciliation fallback: sweep pending orders and confirm any that have a
 * matching on-chain payment. Runs at a reduced frequency.
 */
async function reconcilePendingOrders() {
  try {
    const pending = await db('orders').where({ status: 'pending' });
    for (const order of pending) {
      if (!order.payment_memo && !order.payment_link_id) continue;
      const payments = await server
        .payments()
        .forAccount(order.receiving_account || RECEIVING_ACCOUNTS[0])
        .limit(50)
        .order('desc')
        .call();
      const match = payments.records.find(
        (p) =>
          (order.payment_memo && p.memo === order.payment_memo) ||
          (order.payment_link_id && p.payment_link_id === order.payment_link_id)
      );
      if (match) {
        await confirmMatchingOrder(match);
      }
    }
  } catch (err) {
    logger.error('Payment reconciliation sweep failed', { err: err.message });
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(reconcilePendingOrders, POLL_INTERVAL_MS);
}

function start() {
  stopping = false;
  startStreams();
  startPolling();
}

function stop() {
  stopping = true;
  streamClosers.forEach((close) => {
    try {
      close();
    } catch (_) {
      /* ignore */
    }
  });
  streamClosers = [];
  reconnectTimers.forEach((t) => clearTimeout(t));
  reconnectTimers = [];
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  streamHealth.connected = false;
}

module.exports = {
  start,
  stop,
  getStreamHealth,
  confirmMatchingOrder,
  reconcilePendingOrders,
};
