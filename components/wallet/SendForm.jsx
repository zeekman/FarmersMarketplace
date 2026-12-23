import { useMemo, useState } from 'react';
import { z } from 'zod';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_MAP = BASE32_ALPHABET.split('').reduce((acc, ch, i) => {
  acc[ch] = i;
  return acc;
}, {});

function base32Decode(input) {
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of input) {
    const idx = BASE32_MAP[ch];
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes;
}

function crc16Xmodem(bytes) {
  let crc = 0x0000;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function isValidStrKey(address, versionByte) {
  if (typeof address !== 'string' || address.length === 0) return false;
  const decoded = base32Decode(address);
  if (!decoded || decoded.length < 3) return false;
  if (decoded[0] !== versionByte) return false;
  const payload = decoded.slice(0, -2);
  const checksum = (decoded[decoded.length - 2] << 8) | decoded[decoded.length - 1];
  return crc16Xmodem(payload) === checksum;
}

const G_VERSION = 6 << 3;
const M_VERSION = 12 << 3;

function isValidStellarAddress(address) {
  if (typeof address !== 'string') return false;
  if (address.startsWith('G')) return isValidStrKey(address, G_VERSION);
  if (address.startsWith('M')) return isValidStrKey(address, M_VERSION);
  return false;
}

const FEDERATION_RE = /^[^\s*]+\*[^\s*]+\.[^\s*]+$/;

const KNOWN_EXCHANGE_ADDRESSES = [
  'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
  'GB6REH2FJ5H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2H2',
];

const MIN_RESERVE = 1;

const amountSchema = z
  .string()
  .trim()
  .min(1, 'Amount is required')
  .refine((v) => /^\d+(\.\d+)?$/.test(v), 'Amount must be a positive number')
  .refine((v) => {
    const decimals = v.split('.')[1];
    return !decimals || decimals.length <= 7;
  }, 'Amount can have at most 7 decimal places')
  .refine((v) => Number(v) > 0, 'Amount must be greater than zero');

const memoTextSchema = z.string().max(28, 'Text memo must be 28 characters or fewer');
const memoIdSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || /^\d+$/.test(v), 'Memo ID must be a whole number')
  .refine((v) => v === '' || (BigInt(v) >= 0n && BigInt(v) <= 18446744073709551615n), 'Memo ID is out of range');
const memoHashSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || /^[0-9a-fA-F]{64}$/.test(v), 'Hash memo must be 64 hex characters');

const addressSchema = z
  .string()
  .trim()
  .min(1, 'Destination address is required')
  .refine(
    (v) => isValidStellarAddress(v) || FEDERATION_RE.test(v),
    'Enter a valid Stellar address (G… or M…) or federation address (name*domain)'
  );

export default function SendForm({ availableBalance = 0, onStepUp, onSubmit }) {
  const [mode, setMode] = useState('send');
  const [address, setAddress] = useState('');
  const [resolved, setResolved] = useState(null);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState('');
  const [amount, setAmount] = useState('');
  const [memoType, setMemoType] = useState('text');
  const [memo, setMemo] = useState('');
  const [errors, setErrors] = useState({});
  const [reviewing, setReviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const spendable = useMemo(() => {
    const value = Number(availableBalance) - MIN_RESERVE;
    return value > 0 ? value : 0;
  }, [availableBalance]);

  const effectiveAddress = resolved?.address || address;
  const isKnownExchange = KNOWN_EXCHANGE_ADDRESSES.includes(effectiveAddress);

  const validate = () => {
    const next = {};
    const addrResult = addressSchema.safeParse(address);
    if (!addrResult.success) next.address = addrResult.error.issues[0].message;

    const amountResult = amountSchema.safeParse(amount);
    if (!amountResult.success) {
      next.amount = amountResult.error.issues[0].message;
    } else if (Number(amount) > spendable) {
      next.amount = `Amount exceeds spendable balance (${spendable.toFixed(7)})`;
    }

    const memoResult =
      memoType === 'id' ? memoIdSchema.safeParse(memo) : memoType === 'hash' ? memoHashSchema.safeParse(memo) : memoTextSchema.safeParse(memo);
    if (!memoResult.success) next.memo = memoResult.error.issues[0].message;

    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleAddressBlur = async () => {
    setResolveError('');
    setResolved(null);
    if (!FEDERATION_RE.test(address.trim())) return;
    setResolving(true);
    try {
      const res = await fetch('/wallet/resolve-federation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: address.trim() }),
      });
      if (!res.ok) throw new Error('Federation resolution failed');
      const data = await res.json();
      if (!data || !data.address) throw new Error('Federation address not found');
      setResolved(data);
      if (data.memo && !memo) {
        setMemoType(data.memoType || 'text');
        setMemo(String(data.memo));
      }
    } catch (err) {
      setResolveError(err.message || 'Federation resolution failed');
    } finally {
      setResolving(false);
    }
  };

  const handleMax = () => {
    setAmount(spendable > 0 ? spendable.toFixed(7).replace(/\.?0+$/, '') : '0');
  };

  const handleReview = (e) => {
    e.preventDefault();
    if (!validate()) return;
    setReviewing(true);
  };

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      if (onStepUp) await onStepUp();
      const payload = {
        address: effectiveAddress,
        amount,
        memoType,
        memo,
      };
      if (onSubmit) {
        await onSubmit(mode, payload);
      } else {
        const endpoint = mode === 'withdraw' ? '/wallet/withdraw' : '/wallet/send';
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error('Submission failed');
      }
      setReviewing(false);
    } catch (err) {
      setErrors({ submit: err.message || 'Submission failed' });
    } finally {
      setSubmitting(false);
    }
  };

  if (reviewing) {
    return (
      <div className="send-form review-step">
        <h2>Review {mode === 'withdraw' ? 'Withdrawal' : 'Send'}</h2>
        <dl>
          <dt>To</dt>
          <dd>{effectiveAddress}</dd>
          <dt>Amount</dt>
          <dd>{amount}</dd>
          <dt>Memo ({memoType})</dt>
          <dd>{memo || '—'}</dd>
        </dl>
        {isKnownExchange && !memo && (
          <p className="warning">This is a known exchange address. A memo is usually required or funds may be lost.</p>
        )}
        {errors.submit && <p className="error">{errors.submit}</p>}
        <button type="button" onClick={() => setReviewing(false)} disabled={submitting}>
          Back
        </button>
        <button type="button" onClick={handleConfirm} disabled={submitting}>
          {submitting ? 'Submitting…' : 'Confirm'}
        </button>
      </div>
    );
  }

  return (
    <form className="send-form" onSubmit={handleReview}>
      <div className="mode-toggle">
        <button type="button" className={mode === 'send' ? 'active' : ''} onClick={() => setMode('send')}>
          Send
        </button>
        <button type="button" className={mode === 'withdraw' ? 'active' : ''} onClick={() => setMode('withdraw')}>
          Withdraw
        </button>
      </div>

      <label>
        Destination address
        <input
          type="text"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onBlur={handleAddressBlur}
          placeholder="G…, M…, or name*domain"
        />
      </label>
      {resolving && <p className="hint">Resolving federation address…</p>}
      {resolveError && <p className="error">{resolveError}</p>}
      {resolved && (
        <p className="hint">
          Resolved: {resolved.address}
          {resolved.memo ? ` (memo: ${resolved.memo})` : ''}
        </p>
      )}
      {errors.address && <p className="error">{errors.address}</p>}

      <label>
        Amount
        <input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <button type="button" onClick={handleMax}>
          Max
        </button>
      </label>
      <p className="hint">Spendable: {spendable.toFixed(7)}</p>
      {errors.amount && <p className="error">{errors.amount}</p>}

      <label>
        Memo type
        <select value={memoType} onChange={(e) => setMemoType(e.target.value)}>
          <option value="text">Text</option>
          <option value="id">ID</option>
          <option value="hash">Hash</option>
        </select>
      </label>
      <label>
        Memo
        <input type="text" value={memo} onChange={(e) => setMemo(e.target.value)} />
      </label>
      {isKnownExchange && !memo && (
        <p className="warning">This is a known exchange address. A memo is usually required or funds may be lost.</p>
      )}
      {errors.memo && <p className="error">{errors.memo}</p>}

      <button type="submit">Review</button>
    </form>
  );
}
