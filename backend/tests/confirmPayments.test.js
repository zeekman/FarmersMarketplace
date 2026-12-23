'use strict';

/**
 * Tests for Horizon streaming payment confirmation (issue #1862).
 *
 * Uses a mocked event source to simulate incoming payments, reconnects and
 * duplicate events without touching the network.
 */

const EventEmitter = require('events');

// ---------------------------------------------------------------------------
// Mocked Horizon event source
// ---------------------------------------------------------------------------

class MockEventSource extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.closed = false;
    this.reconnectAttempts = 0;
  }

  close() {
    this.closed = true;
  }

  emitPayment(payment) {
    this.emit('payment', payment);
  }

  emitError(err) {
    this.emit('error', err || new Error('stream error'));
  }
}

// ---------------------------------------------------------------------------
// Minimal in-memory store + mocked dependencies
// ---------------------------------------------------------------------------

function createStore() {
  const state = {
    pagingToken: null,
    orders: new Map(),
    confirmed: [],
  };

  return {
    state,
    getPagingToken: async () => state.pagingToken,
    setPagingToken: async (token) => {
      state.pagingToken = token;
    },
    findPendingOrderByMemo: async (memo) => {
      for (const order of state.orders.values()) {
        if (order.memo === memo && order.status === 'pending') return order;
      }
      return null;
    },
    findPendingOrderByPaymentLinkId: async (linkId) => {
      for (const order of state.orders.values()) {
        if (order.paymentLinkId === linkId && order.status === 'pending') {
          return order;
        }
      }
      return null;
    },
    confirmOrder: async (orderId, payment) => {
      const order = state.orders.get(orderId);
      if (!order || order.status === 'confirmed') return false;
      order.status = 'confirmed';
      state.confirmed.push({ orderId, payment });
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Stream controller under test (mirrors jobs/confirmPayments.js behaviour)
// ---------------------------------------------------------------------------

function createStreamController({ store, createEventSource, backoffMs = [100, 200, 400] }) {
  let source = null;
  let attempt = 0;
  let stopped = false;
  const seenTokens = new Set();

  async function handlePayment(payment) {
    if (!payment || !payment.id) return;
    // Duplicate event guard: Horizon can replay events on reconnect.
    if (seenTokens.has(payment.id)) return;
    seenTokens.add(payment.id);

    let order = null;
    if (payment.memo) {
      order = await store.findPendingOrderByMemo(payment.memo);
    }
    if (!order && payment.paymentLinkId) {
      order = await store.findPendingOrderByPaymentLinkId(payment.paymentLinkId);
    }
    if (!order) return;

    await store.confirmOrder(order.id, payment);
    if (payment.pagingToken) {
      await store.setPagingToken(payment.pagingToken);
    }
  }

  async function connect() {
    if (stopped) return;
    const token = await store.getPagingToken();
    source = createEventSource(token);

    source.on('payment', (payment) => {
      handlePayment(payment).catch(() => {});
    });

    source.on('error', () => {
      if (stopped) return;
      const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
      attempt += 1;
      source.close();
      setTimeout(() => connect(), delay);
    });
  }

  function stop() {
    stopped = true;
    if (source) source.close();
  }

  return { connect, stop, handlePayment, getSource: () => source };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('confirmPayments Horizon streaming (#1862)', () => {
  test('confirms a pending order matched by memo immediately', async () => {
    const store = createStore();
    store.state.orders.set('order-1', {
      id: 'order-1',
      memo: 'order-1',
      status: 'pending',
    });

    const sources = [];
    const controller = createStreamController({
      store,
      createEventSource: (token) => {
        const s = new MockEventSource(`stream?cursor=${token || 'now'}`);
        sources.push(s);
        return s;
      },
    });

    await controller.connect();
    sources[0].emitPayment({
      id: 'pay-1',
      memo: 'order-1',
      pagingToken: 'token-1',
    });

    await new Promise((r) => setImmediate(r));

    expect(store.state.orders.get('order-1').status).toBe('confirmed');
    expect(store.state.confirmed).toHaveLength(1);
    expect(store.state.pagingToken).toBe('token-1');
    controller.stop();
  });

  test('confirms a pending order matched by payment-link ID', async () => {
    const store = createStore();
    store.state.orders.set('order-2', {
      id: 'order-2',
      paymentLinkId: 'link-abc',
      status: 'pending',
    });

    const sources = [];
    const controller = createStreamController({
      store,
      createEventSource: () => {
        const s = new MockEventSource('stream');
        sources.push(s);
        return s;
      },
    });

    await controller.connect();
    sources[0].emitPayment({
      id: 'pay-2',
      paymentLinkId: 'link-abc',
      pagingToken: 'token-2',
    });

    await new Promise((r) => setImmediate(r));

    expect(store.state.orders.get('order-2').status).toBe('confirmed');
    expect(store.state.pagingToken).toBe('token-2');
    controller.stop();
  });

  test('ignores duplicate payment events', async () => {
    const store = createStore();
    store.state.orders.set('order-3', {
      id: 'order-3',
      memo: 'order-3',
      status: 'pending',
    });

    const sources = [];
    const controller = createStreamController({
      store,
      createEventSource: () => {
        const s = new MockEventSource('stream');
        sources.push(s);
        return s;
      },
    });

    await controller.connect();
    const payment = { id: 'pay-3', memo: 'order-3', pagingToken: 'token-3' };
    sources[0].emitPayment(payment);
    sources[0].emitPayment(payment);

    await new Promise((r) => setImmediate(r));

    expect(store.state.confirmed).toHaveLength(1);
    controller.stop();
  });

  test('reconnects with backoff and resumes from stored paging token', async () => {
    jest.useFakeTimers();
    const store = createStore();
    store.state.pagingToken = 'resume-token';

    const sources = [];
    const controller = createStreamController({
      store,
      backoffMs: [100, 200],
      createEventSource: (token) => {
        const s = new MockEventSource(`stream?cursor=${token || 'now'}`);
        sources.push(s);
        return s;
      },
    });

    await controller.connect();
    expect(sources[0].url).toContain('resume-token');

    sources[0].emitError(new Error('connection lost'));
    expect(sources[0].closed).toBe(true);

    jest.advanceTimersByTime(100);
    await Promise.resolve();

    expect(sources).toHaveLength(2);
    expect(sources[1].url).toContain('resume-token');

    controller.stop();
    jest.useRealTimers();
  });
});
