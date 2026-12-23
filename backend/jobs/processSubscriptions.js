'use strict';

const RETRY_DELAYS_MS = [1 * 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const DEFAULT_GRACE_DAYS = 3;
const WALLET_FUNDING_PATH = '/wallet/fund';

function getGraceDays() {
  const parsed = Number(process.env.SUBSCRIPTION_GRACE_DAYS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_GRACE_DAYS;
}

function classifyError(error) {
  const message = String((error && error.message) || error || '').toLowerCase();
  const status = error && (error.status || error.statusCode);

  if (
    message.includes('insufficient balance') ||
    message.includes('insufficient funds') ||
    message.includes('product discontinued') ||
    message.includes('discontinued') ||
    (error && (error.code === 'INSUFFICIENT_BALANCE' || error.code === 'PRODUCT_DISCONTINUED'))
  ) {
    return 'permanent';
  }

  if (
    (typeof status === 'number' && status >= 500) ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('horizon') ||
    message.includes('network') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('service unavailable')
  ) {
    return 'transient';
  }

  return 'transient';
}

function attemptKey(subscriptionId, periodStart) {
  return `${subscriptionId}:${new Date(periodStart).toISOString()}`;
}

function getPeriodStart(subscription, now) {
  if (subscription.periodStart) return subscription.periodStart;
  if (subscription.currentPeriodStart) return subscription.currentPeriodStart;
  if (subscription.nextBillingDate) return subscription.nextBillingDate;
  return now;
}

function addMs(date, ms) {
  return new Date(new Date(date).getTime() + ms);
}

function addDays(date, days) {
  return addMs(date, days * 24 * 60 * 60 * 1000);
}

async function notifyBuyer({ subscription, type, attempt, nextRetryAt, pausedAt, walletFundingUrl }) {
  const payload = {
    subscriptionId: subscription.id,
    buyerId: subscription.buyerId || subscription.userId,
    type,
    attempt,
    nextRetryAt,
    pausedAt,
    link: walletFundingUrl,
    message:
      type === 'subscription_paused'
        ? 'Your subscription has been paused because payment could not be completed. Please fund your wallet to resume.'
        : 'Your subscription renewal payment failed. Please fund your wallet to avoid interruption.',
  };

  const channels = ['email', 'push', 'in_app'];
  await Promise.all(
    channels.map(async (channel) => {
      if (typeof subscription.notify === 'function') {
        await subscription.notify({ ...payload, channel });
      } else if (subscription.notifier && typeof subscription.notifier.send === 'function') {
        await subscription.notifier.send({ ...payload, channel });
      }
    })
  );
}

async function processSubscriptions({
  subscriptions = [],
  now = new Date(),
  createOrder,
  saveSubscription,
  notify = notifyBuyer,
  walletFundingUrl = WALLET_FUNDING_PATH,
  graceDays = getGraceDays(),
} = {}) {
  const results = [];

  for (const subscription of subscriptions) {
    const periodStart = getPeriodStart(subscription, now);
    const key = attemptKey(subscription.id, periodStart);
    const attempts = subscription.renewalAttempts || {};

    if (attempts[key] && attempts[key].status === 'succeeded') {
      results.push({ subscriptionId: subscription.id, status: 'already_succeeded' });
      continue;
    }

    const attemptState = attempts[key] || {
      status: 'pending',
      count: 0,
      nextRetryAt: null,
      firstFailedAt: null,
      lastError: null,
    };

    if (attemptState.nextRetryAt && new Date(attemptState.nextRetryAt) > new Date(now)) {
      results.push({ subscriptionId: subscription.id, status: 'waiting_retry', nextRetryAt: attemptState.nextRetryAt });
      continue;
    }

    if (subscription.status === 'paused') {
      results.push({ subscriptionId: subscription.id, status: 'paused' });
      continue;
    }

    try {
      await createOrder({ subscription, periodStart, attempt: attemptState.count + 1 });
      attemptState.status = 'succeeded';
      attemptState.lastError = null;
      attemptState.nextRetryAt = null;
      attempts[key] = attemptState;
      subscription.renewalAttempts = attempts;
      subscription.status = 'active';
      subscription.lastRenewalAt = now;
      await saveSubscription(subscription);
      results.push({ subscriptionId: subscription.id, status: 'succeeded' });
    } catch (error) {
      const failureType = classifyError(error);
      attemptState.count += 1;
      attemptState.lastError = error && error.message ? error.message : String(error);
      attemptState.firstFailedAt = attemptState.firstFailedAt || now;

      if (failureType === 'permanent') {
        attemptState.status = 'failed_permanent';
        attemptState.nextRetryAt = null;
        subscription.status = 'past_due';
        subscription.pastDueAt = now;
        subscription.pausedAt = addDays(now, graceDays);
        attempts[key] = attemptState;
        subscription.renewalAttempts = attempts;
        await saveSubscription(subscription);
        await notify({
          subscription,
          type: 'subscription_payment_failed',
          attempt: attemptState.count,
          nextRetryAt: null,
          pausedAt: subscription.pausedAt,
          walletFundingUrl,
        });
        results.push({ subscriptionId: subscription.id, status: 'failed_permanent' });
        continue;
      }

      const retryIndex = attemptState.count - 1;
      if (retryIndex < RETRY_DELAYS_MS.length) {
        attemptState.status = 'retry_scheduled';
        attemptState.nextRetryAt = addMs(now, RETRY_DELAYS_MS[retryIndex]);
        attempts[key] = attemptState;
        subscription.renewalAttempts = attempts;
        if (attemptState.count === 1) {
          subscription.status = 'past_due';
          subscription.pastDueAt = now;
          subscription.pausedAt = addDays(now, graceDays);
          await notify({
            subscription,
            type: 'subscription_payment_failed',
            attempt: attemptState.count,
            nextRetryAt: attemptState.nextRetryAt,
            pausedAt: subscription.pausedAt,
            walletFundingUrl,
          });
        }
        await saveSubscription(subscription);
        results.push({ subscriptionId: subscription.id, status: 'retry_scheduled', nextRetryAt: attemptState.nextRetryAt });
        continue;
      }

      attemptState.status = 'failed';
      attemptState.nextRetryAt = null;
      subscription.status = 'past_due';
      subscription.pastDueAt = subscription.pastDueAt || now;
      subscription.pausedAt = addDays(subscription.pastDueAt, graceDays);
      attempts[key] = attemptState;
      subscription.renewalAttempts = attempts;
      await saveSubscription(subscription);
      results.push({ subscriptionId: subscription.id, status: 'past_due' });
    }
  }

  return results;
}

module.exports = {
  processSubscriptions,
  classifyError,
  RETRY_DELAYS_MS,
  WALLET_FUNDING_PATH,
};
