'use strict';

const { Horizon } = require('@stellar/stellar-sdk');

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
const STREAM_ACCOUNTS = (process.env.HORIZON_STREAM_ACCOUNTS || process.env.PLATFORM_RECEIVING_ACCOUNT || '')
  .split(',')
  .map((a) => a.trim())
  .filter(Boolean);

const BASE_BACKOFF_MS = Number(process.env.HORIZON_STREAM_BACKOFF_MS || 1000);
const MAX_BACKOFF_MS = Number(process.env.HORIZON_STREAM_MAX_BACKOFF_MS || 30000);

const state = {
  connected: false,
  accounts: STREAM_ACCOUNTS,
  lastEventAt: null,
  lastPagingToken: null,
  reconnectAttempts: 0,
  lastError: null,
};

let server = null;
let closeFns = [];
let stopped = true;
let reconnectTimer = null;
let onPayment = null;
let pagingTokenStore = null;

function getServer() {
  if (!server) server = new Horizon.Server(HORIZON_URL);
  return server;
}

function getHealth() {
  return {
    connected: state.connected,
    accounts: state.accounts,
    lastEventAt: state.lastEventAt,
    lastPagingToken: state.lastPagingToken,
    reconnectAttempts: state.reconnectAttempts,
    lastError: state.lastError,
  };
}

function scheduleReconnect() {
  if (stopped) return;
  const attempt = state.reconnectAttempts + 1;
  state.reconnectAttempts = attempt;
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    openStreams();
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

function closeStreams() {
  for (const close of closeFns) {
    try {
      close();
    } catch (_) {
      // ignore close errors
    }
  }
  closeFns = [];
  state.connected = false;
}

function handlePayment(account, payment) {
  if (!payment || payment.type !== 'payment') return;
  const token = payment.paging_token;
  if (token && token === state.lastPagingToken) return;
  state.lastEventAt = new Date().toISOString();
  if (token) {
    state.lastPagingToken = token;
    if (pagingTokenStore) {
      try {
        pagingTokenStore.set(account, token);
      } catch (_) {
        // persistence failures should not break streaming
      }
    }
  }
  if (onPayment) {
    try {
      onPayment(payment, account);
    } catch (err) {
      state.lastError = err && err.message ? err.message : String(err);
    }
  }
}

function openStreams() {
  if (stopped) return;
  closeStreams();
  const horizon = getServer();
  let opened = 0;
  for (const account of state.accounts) {
    const cursor = pagingTokenStore ? pagingTokenStore.get(account) : null;
    const builder = horizon.payments().forAccount(account);
    if (cursor) builder.cursor(cursor);
    const close = builder.stream({
      onmessage: (payment) => handlePayment(account, payment),
      onerror: (err) => {
        state.lastError = err && err.message ? err.message : String(err);
        state.connected = false;
        scheduleReconnect();
      },
    });
    closeFns.push(close);
    opened += 1;
  }
  if (opened > 0) {
    state.connected = true;
    state.reconnectAttempts = 0;
  }
}

function startHorizonStream({ accounts, onPayment: paymentHandler, pagingTokenStore: store } = {}) {
  if (accounts && accounts.length) state.accounts = accounts;
  if (paymentHandler) onPayment = paymentHandler;
  if (store) pagingTokenStore = store;
  if (!state.accounts.length) {
    state.lastError = 'No receiving accounts configured for Horizon stream';
    return;
  }
  stopped = false;
  openStreams();
}

function stopHorizonStream() {
  stopped = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  closeStreams();
}

module.exports = {
  startHorizonStream,
  stopHorizonStream,
  getHealth,
  handlePayment,
};
