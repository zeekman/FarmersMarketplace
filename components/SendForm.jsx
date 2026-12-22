import React, { useCallback, useEffect, useRef, useState } from 'react';
import { sendWalletPayment } from '../api/client';

const initialState = {
  recipient: '',
  amount: '',
  asset: 'XLM',
  memo: '',
};

export default function SendForm({ onSuccess, onError, disabled = false }) {
  const [form, setForm] = useState(initialState);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleChange = useCallback((event) => {
    const { name, value } = event.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  }, []);

  const handleSubmit = useCallback(
    async (event) => {
      event.preventDefault();
      if (submitting || disabled) return;

      setSubmitting(true);
      setError(null);

      try {
        const result = await sendWalletPayment({
          recipient: form.recipient.trim(),
          amount: form.amount,
          asset: form.asset,
          memo: form.memo.trim(),
        });

        if (!mountedRef.current) return;
        setForm(initialState);
        if (onSuccess) onSuccess(result);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err?.message || 'Failed to send payment');
        if (onError) onError(err);
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [form, submitting, disabled, onSuccess, onError]
  );

  const isDisabled = submitting || disabled;

  return (
    <form className="send-form" onSubmit={handleSubmit} aria-busy={submitting}>
      <div className="send-form__field">
        <label htmlFor="send-recipient">Recipient</label>
        <input
          id="send-recipient"
          name="recipient"
          type="text"
          value={form.recipient}
          onChange={handleChange}
          placeholder="G..."
          autoComplete="off"
          disabled={isDisabled}
          required
        />
      </div>

      <div className="send-form__field">
        <label htmlFor="send-amount">Amount</label>
        <input
          id="send-amount"
          name="amount"
          type="number"
          min="0"
          step="any"
          value={form.amount}
          onChange={handleChange}
          placeholder="0.00"
          disabled={isDisabled}
          required
        />
      </div>

      <div className="send-form__field">
        <label htmlFor="send-asset">Asset</label>
        <select
          id="send-asset"
          name="asset"
          value={form.asset}
          onChange={handleChange}
          disabled={isDisabled}
        >
          <option value="XLM">XLM</option>
          <option value="USDC">USDC</option>
        </select>
      </div>

      <div className="send-form__field">
        <label htmlFor="send-memo">Memo (optional)</label>
        <input
          id="send-memo"
          name="memo"
          type="text"
          value={form.memo}
          onChange={handleChange}
          placeholder="Optional memo"
          disabled={isDisabled}
        />
      </div>

      {error && (
        <p className="send-form__error" role="alert">
          {error}
        </p>
      )}

      <button type="submit" className="send-form__submit" disabled={isDisabled}>
        {submitting ? (
          <>
            <span className="spinner" aria-hidden="true" />
            Sending...
          </>
        ) : (
          'Send'
        )}
      </button>
    </form>
  );
}
