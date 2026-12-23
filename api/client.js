/**
 * API client with idempotency key support for payment actions.
 *
 * Each user-initiated payment action (place order, wallet send, withdraw,
 * merge, refund, claim, submit signed XDR) is assigned a UUID v4
 * `Idempotency-Key` header. The key is reused across automatic retries of the
 * same action and regenerated only after a definitive success or a
 * non-retryable failure.
 */

const IDEMPOTENCY_ACTIONS = new Set([
  'placeOrder',
  'walletSend',
  'withdraw',
  'merge',
  'refund',
  'claim',
  'submitSignedXdr',
]);

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 300;

/**
 * Generate a RFC 4122 version 4 UUID.
 * Uses crypto.randomUUID when available, otherwise falls back to
 * crypto.getRandomValues.
 */
export function generateUuidV4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  // Set version (4) and variant (10xx) bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return (
    `${hex[0]}${hex[1]}${hex[2]}${hex[3]}-` +
    `${hex[4]}${hex[5]}-` +
    `${hex[6]}${hex[7]}-` +
    `${hex[8]}${hex[9]}-` +
    `${hex[10]}${hex[11]}${hex[12]}${hex[13]}${hex[14]}${hex[15]}`
  );
}

function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status);
}

function isRetryableError(error) {
  // Network errors (no response) are retryable; aborts are not.
  if (!error) return false;
  if (error.name === 'AbortError') return false;
  if (error.status != null) return isRetryableStatus(error.status);
  return true;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Perform a fetch with automatic retries. The same `idempotencyKey` is sent on
 * every attempt so the server can deduplicate retried requests.
 */
async function fetchWithRetry(url, options, idempotencyKey) {
  let attempt = 0;
  let lastError;

  while (attempt <= MAX_RETRIES) {
    const headers = { ...(options.headers || {}) };
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    try {
      const response = await fetch(url, { ...options, headers });

      if (response.ok) {
        return response;
      }

      if (!isRetryableStatus(response.status) || attempt === MAX_RETRIES) {
        return response;
      }

      lastError = new Error(`Request failed with status ${response.status}`);
      lastError.status = response.status;
    } catch (error) {
      lastError = error;
      if (!isRetryableError(error) || attempt === MAX_RETRIES) {
        throw error;
      }
    }

    attempt += 1;
    await delay(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1));
  }

  throw lastError;
}

/**
 * Execute a payment action with an idempotency key.
 *
 * The key is generated once per call and reused across all automatic retries.
 * It is discarded after the call settles (success or non-retryable failure),
 * so the next user action gets a fresh key.
 */
export async function requestWithIdempotency(action, url, options = {}) {
  const idempotencyKey = IDEMPOTENCY_ACTIONS.has(action)
    ? generateUuidV4()
    : undefined;

  return fetchWithRetry(url, options, idempotencyKey);
}

/**
 * Convenience wrappers for each payment action. Each call represents a single
 * user action and therefore generates its own idempotency key.
 */
export const apiClient = {
  placeOrder(url, options) {
    return requestWithIdempotency('placeOrder', url, options);
  },
  walletSend(url, options) {
    return requestWithIdempotency('walletSend', url, options);
  },
  withdraw(url, options) {
    return requestWithIdempotency('withdraw', url, options);
  },
  merge(url, options) {
    return requestWithIdempotency('merge', url, options);
  },
  refund(url, options) {
    return requestWithIdempotency('refund', url, options);
  },
  claim(url, options) {
    return requestWithIdempotency('claim', url, options);
  },
  submitSignedXdr(url, options) {
    return requestWithIdempotency('submitSignedXdr', url, options);
  },
};

export default apiClient;
