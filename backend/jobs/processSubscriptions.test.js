'use strict';

/**
 * Tests for jobs/processSubscriptions.js
 *
 * Covers issue #1861:
 *  - retry schedule (+1h, +6h, +24h) and transition to past_due / paused
 *  - buyer notifications (email, push, in-app) on first failure and on pause
 *  - transient vs permanent error classification
 *  - idempotency per (subscription_id, period_start)
 */

const mockSendEmail = jest.fn();
const mockSendPush = jest.fn();
const mockCreateNotification = jest.fn();
const mockFindDueSubscriptions = jest.fn();
const mockFindAttempt = jest.fn();
const mockRecordAttempt = jest.fn();
const mockUpdateSubscription = jest.fn();
const mockCreateOrder = jest.fn();
const mockChargeWallet = jest.fn();
const mockGetProduct = jest.fn();

jest.mock('../services/emailService', () => ({
  sendEmail: (...args) => mockSendEmail(...args),
}));

jest.mock('../services/pushService', () => ({
  sendPush: (...args) => mockSendPush(...args),
}));

jest.mock('../services/notificationService', () => ({
  createNotification: (...args) => mockCreateNotification(...args),
}));

jest.mock('../models/subscription', () => ({
  findDueSubscriptions: (...args) => mockFindDueSubscriptions(...args),
  updateSubscription: (...args) => mockUpdateSubscription(...args),
}));

jest.mock('../models/renewalAttempt', () => ({
  findAttempt: (...args) => mockFindAttempt(...args),
  recordAttempt: (...args) => mockRecordAttempt(...args),
}));

jest.mock('../models/order', () => ({
  createOrder: (...args) => mockCreateOrder(...args),
}));

jest.mock('../services/walletService', () => ({
  chargeWallet: (...args) => mockChargeWallet(...args),
}));

jest.mock('../models/product', () => ({
  getProduct: (...args) => mockGetProduct(...args),
}));

const {
  processSubscriptions,
  classifyError,
  RETRY_DELAYS_MS,
  GRACE_DAYS,
} = require('./processSubscriptions');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeSubscription(overrides = {}) {
  return {
    id: 'sub_1',
    buyerId: 'buyer_1',
    buyerEmail: 'buyer@example.com',
    productId: 'prod_1',
    status: 'active',
    periodStart: new Date('2024-01-01T00:00:00Z'),
    retryCount: 0,
    nextRetryAt: null,
    pastDueSince: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindAttempt.mockResolvedValue(null);
  mockRecordAttempt.mockResolvedValue({ id: 'attempt_1' });
  mockUpdateSubscription.mockResolvedValue({});
  mockCreateOrder.mockResolvedValue({ id: 'order_1' });
  mockChargeWallet.mockResolvedValue({ success: true });
  mockGetProduct.mockResolvedValue({ id: 'prod_1', active: true });
  mockSendEmail.mockResolvedValue({});
  mockSendPush.mockResolvedValue({});
  mockCreateNotification.mockResolvedValue({});
});

describe('classifyError', () => {
  it('treats Horizon 5xx as transient', () => {
    expect(classifyError({ status: 503 })).toBe('transient');
    expect(classifyError({ status: 500 })).toBe('transient');
  });

  it('treats timeouts as transient', () => {
    expect(classifyError({ code: 'ETIMEDOUT' })).toBe('transient');
    expect(classifyError(new Error('request timeout'))).toBe('transient');
  });

  it('treats insufficient balance as permanent', () => {
    expect(classifyError({ code: 'INSUFFICIENT_BALANCE' })).toBe('permanent');
  });

  it('treats discontinued product as permanent', () => {
    expect(classifyError({ code: 'PRODUCT_DISCONTINUED' })).toBe('permanent');
  });
});

describe('processSubscriptions', () => {
  it('schedules retries at +1h, +6h and +24h on transient failures', async () => {
    const sub = makeSubscription();
    mockFindDueSubscriptions.mockResolvedValue([sub]);
    mockChargeWallet.mockRejectedValue({ status: 503 });

    const now = new Date('2024-01-01T00:00:00Z');
    await processSubscriptions(now);

    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        retryCount: 1,
        nextRetryAt: new Date(now.getTime() + RETRY_DELAYS_MS[0]),
      })
    );
    expect(RETRY_DELAYS_MS).toEqual([1 * HOUR, 6 * HOUR, 24 * HOUR]);
  });

  it('moves subscription to past_due after the final failure', async () => {
    const sub = makeSubscription({ retryCount: 3 });
    mockFindDueSubscriptions.mockResolvedValue([sub]);
    mockChargeWallet.mockRejectedValue({ status: 503 });

    const now = new Date('2024-01-01T00:00:00Z');
    await processSubscriptions(now);

    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        status: 'past_due',
        pastDueSince: now,
        nextRetryAt: null,
      })
    );
  });

  it('moves past_due subscription to paused after grace period', async () => {
    const pastDueSince = new Date('2024-01-01T00:00:00Z');
    const sub = makeSubscription({
      status: 'past_due',
      pastDueSince,
      retryCount: 3,
    });
    mockFindDueSubscriptions.mockResolvedValue([sub]);

    const now = new Date(pastDueSince.getTime() + GRACE_DAYS * DAY + 1);
    await processSubscriptions(now);

    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ status: 'paused' })
    );
  });

  it('notifies buyer by email, push and in-app on first failure', async () => {
    const sub = makeSubscription({ retryCount: 0 });
    mockFindDueSubscriptions.mockResolvedValue([sub]);
    mockChargeWallet.mockRejectedValue({ status: 503 });

    await processSubscriptions(new Date('2024-01-01T00:00:00Z'));

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendPush).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);

    const emailArgs = mockSendEmail.mock.calls[0][0];
    expect(emailArgs.to).toBe('buyer@example.com');
    expect(emailArgs.link).toMatch(/wallet/i);
  });

  it('notifies buyer when subscription is paused', async () => {
    const pastDueSince = new Date('2024-01-01T00:00:00Z');
    const sub = makeSubscription({
      status: 'past_due',
      pastDueSince,
      retryCount: 3,
    });
    mockFindDueSubscriptions.mockResolvedValue([sub]);

    const now = new Date(pastDueSince.getTime() + GRACE_DAYS * DAY + 1);
    await processSubscriptions(now);

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendPush).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
  });

  it('skips retry schedule on permanent errors', async () => {
    const sub = makeSubscription();
    mockFindDueSubscriptions.mockResolvedValue([sub]);
    mockChargeWallet.mockRejectedValue({ code: 'INSUFFICIENT_BALANCE' });

    await processSubscriptions(new Date('2024-01-01T00:00:00Z'));

    expect(mockUpdateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        status: 'past_due',
        nextRetryAt: null,
      })
    );
  });

  it('is idempotent per (subscription_id, period_start)', async () => {
    const sub = makeSubscription();
    mockFindDueSubscriptions.mockResolvedValue([sub]);
    mockFindAttempt.mockResolvedValue({ id: 'attempt_existing', status: 'succeeded' });

    await processSubscriptions(new Date('2024-01-01T00:00:00Z'));

    expect(mockChargeWallet).not.toHaveBeenCalled();
    expect(mockCreateOrder).not.toHaveBeenCalled();
  });
});
