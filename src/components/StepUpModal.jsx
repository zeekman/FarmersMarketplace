import { useEffect, useRef, useState } from 'react';

/**
 * Shared 2FA step-up challenge modal.
 *
 * Rendered by the API client when the backend responds with a step-up
 * requirement (e.g. `STEP_UP_REQUIRED`). The client owns the promise
 * resolution; this component only collects the TOTP / recovery code and
 * reports confirm or cancel.
 */
export default function StepUpModal({
  open,
  reason = '',
  onConfirm,
  onCancel,
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef(null);
  const dialogRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setCode('');
    setError('');
    setSubmitting(false);
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel?.();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = dialogRef.current?.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable || focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  const handleSubmit = async (event) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (!trimmed) {
      setError('Enter your authentication code.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onConfirm?.(trimmed);
    } catch (err) {
      setError(err?.message || 'Invalid authentication code.');
      setSubmitting(false);
    }
  };

  return (
    <div
      className="step-up-modal__backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel?.();
      }}
    >
      <div
        ref={dialogRef}
        className="step-up-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="step-up-modal-title"
        aria-describedby={reason ? 'step-up-modal-reason' : undefined}
      >
        <h2 id="step-up-modal-title" className="step-up-modal__title">
          Two-factor authentication required
        </h2>
        {reason ? (
          <p id="step-up-modal-reason" className="step-up-modal__reason">
            {reason}
          </p>
        ) : (
          <p id="step-up-modal-reason" className="step-up-modal__reason">
            Enter a code from your authenticator app or a recovery code to continue.
          </p>
        )}

        <form onSubmit={handleSubmit} noValidate>
          <label htmlFor="step-up-modal-code" className="step-up-modal__label">
            Authentication code
          </label>
          <input
            id="step-up-modal-code"
            ref={inputRef}
            className="step-up-modal__input"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={error ? 'step-up-modal-error' : undefined}
            disabled={submitting}
          />
          {error ? (
            <p id="step-up-modal-error" className="step-up-modal__error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="step-up-modal__actions">
            <button
              type="button"
              className="step-up-modal__cancel"
              onClick={() => onCancel?.()}
              disabled={submitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="step-up-modal__confirm"
              disabled={submitting}
            >
              {submitting ? 'Verifying…' : 'Verify'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
