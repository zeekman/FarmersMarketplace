import { useCallback, useRef, useState } from 'react';
import { placeOrder } from '../api/client';

/**
 * Generates a UUID v4 string for use as an Idempotency-Key.
 * Falls back to a manual implementation when crypto.randomUUID is unavailable.
 */
function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Hook that manages the checkout submission flow.
 *
 * - Keeps a stable Idempotency-Key per user action so automatic retries
 *   (e.g. inside api/client.js) reuse the same key.
 * - Regenerates the key only after a definitive success or a non-retryable
 *   failure.
 * - Exposes `isSubmitting` so submit buttons can be disabled with a spinner
 *   while a request is in flight, blocking double submission.
 */
export function useCheckout() {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const idempotencyKeyRef = useRef(null);

  const getOrCreateKey = useCallback(() => {
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateIdempotencyKey();
    }
    return idempotencyKeyRef.current;
  }, []);

  const resetKey = useCallback(() => {
    idempotencyKeyRef.current = null;
  }, []);

  const submitOrder = useCallback(
    async (orderPayload) => {
      if (isSubmitting) {
        return null;
      }

      const idempotencyKey = getOrCreateKey();
      setIsSubmitting(true);
      setError(null);

      try {
        const result = await placeOrder(orderPayload, { idempotencyKey });
        // Definitive success: regenerate the key for the next user action.
        resetKey();
        return result;
      } catch (err) {
        // Retryable failures keep the same key so retries are deduplicated.
        // Non-retryable failures regenerate the key for the next attempt.
        const retryable = err && (err.retryable === true || err.status >= 500);
        if (!retryable) {
          resetKey();
        }
        setError(err);
        throw err;
      } finally {
        setIsSubmitting(false);
      }
    },
    [isSubmitting, getOrCreateKey, resetKey]
  );

  return {
    submitOrder,
    isSubmitting,
    error,
    getOrCreateKey,
    resetKey,
  };
}

export default useCheckout;
