import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNetwork } from '../../context/NetworkContext';
import { getFreighterAddress, isFreighterConnected } from '../../utils/freighter';

const PAY_PLATFORM = 'platform';
const PAY_FREIGHTER = 'freighter';

function getFreighterNetworkPassphrase(network) {
  if (network === 'mainnet' || network === 'public') {
    return 'Public Global Stellar Network ; September 2015';
  }
  return 'Test SDF Network ; September 2015';
}

function normalizeNetwork(network) {
  if (!network) return 'testnet';
  const value = String(network).toLowerCase();
  if (value === 'public' || value === 'mainnet') return 'mainnet';
  return 'testnet';
}

export default function CheckoutModal({ order, open, onClose, onPaid }) {
  const { network } = useNetwork();
  const [method, setMethod] = useState(PAY_PLATFORM);
  const [freighterAddress, setFreighterAddress] = useState(null);
  const [freighterNetwork, setFreighterNetwork] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const appNetwork = normalizeNetwork(network);
  const freighterAvailable = Boolean(freighterAddress);
  const networkMismatch =
    method === PAY_FREIGHTER &&
    freighterNetwork &&
    normalizeNetwork(freighterNetwork) !== appNetwork;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    async function loadFreighter() {
      try {
        const connected = await isFreighterConnected();
        if (!connected || cancelled) return;
        const address = await getFreighterAddress();
        if (cancelled) return;
        setFreighterAddress(address || null);
        if (typeof window !== 'undefined' && window.freighterApi?.getNetwork) {
          const net = await window.freighterApi.getNetwork();
          if (!cancelled) setFreighterNetwork(net);
        }
      } catch {
        if (!cancelled) setFreighterAddress(null);
      }
    }
    loadFreighter();
    return () => {
      cancelled = true;
    };
  }, [open]);

  const resetState = useCallback(() => {
    setLoading(false);
    setError(null);
  }, []);

  const handleClose = useCallback(() => {
    resetState();
    onClose?.();
  }, [onClose, resetState]);

  const handlePlatformPay = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/orders/${order.id}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error('Payment failed');
      const data = await res.json();
      onPaid?.(data);
    } catch (err) {
      setError(err.message || 'Payment failed');
    } finally {
      setLoading(false);
    }
  }, [order, onPaid]);

  const handleFreighterPay = useCallback(async () => {
    if (networkMismatch) {
      setError(
        `Freighter is on ${normalizeNetwork(freighterNetwork)} but the app is on ${appNetwork}. Switch networks in Freighter to continue.`
      );
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const prepareRes = await fetch(`/orders/${order.id}/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: freighterAddress }),
      });
      if (!prepareRes.ok) throw new Error('Could not prepare transaction');
      const { xdr } = await prepareRes.json();

      const freighter = await import('@stellar/freighter-api');
      const passphrase = getFreighterNetworkPassphrase(appNetwork);
      let signedXdr;
      try {
        signedXdr = await freighter.signTransaction(xdr, {
          networkPassphrase: passphrase,
          address: freighterAddress,
        });
      } catch (signErr) {
        if (
          signErr?.code === 'SIGN_REJECTED' ||
          /reject|denied|cancel/i.test(signErr?.message || '')
        ) {
          setLoading(false);
          return;
        }
        throw signErr;
      }

      const submitRes = await fetch(`/orders/${order.id}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ xdr: signedXdr, address: freighterAddress }),
      });
      if (!submitRes.ok) throw new Error('Transaction submission failed');
      const data = await submitRes.json();
      onPaid?.(data);
    } catch (err) {
      setError(err.message || 'Payment failed');
    } finally {
      setLoading(false);
    }
  }, [order, freighterAddress, freighterNetwork, appNetwork, networkMismatch, onPaid]);

  const handlePay = useCallback(() => {
    if (method === PAY_FREIGHTER) return handleFreighterPay();
    return handlePlatformPay();
  }, [method, handleFreighterPay, handlePlatformPay]);

  const options = useMemo(() => {
    const list = [{ value: PAY_PLATFORM, label: 'Pay with platform wallet' }];
    if (freighterAvailable) {
      list.push({ value: PAY_FREIGHTER, label: 'Pay with Freighter' });
    }
    return list;
  }, [freighterAvailable]);

  if (!open) return null;

  return (
    <div className="checkout-modal" role="dialog" aria-modal="true">
      <h2>Checkout</h2>
      <fieldset>
        <legend>Payment method</legend>
        {options.map((opt) => (
          <label key={opt.value}>
            <input
              type="radio"
              name="payment-method"
              value={opt.value}
              checked={method === opt.value}
              onChange={() => setMethod(opt.value)}
              disabled={loading}
            />
            {opt.label}
          </label>
        ))}
      </fieldset>

      {method === PAY_FREIGHTER && networkMismatch && (
        <p className="checkout-error" role="alert">
          Freighter is on {normalizeNetwork(freighterNetwork)} but the app is on {appNetwork}. Switch networks in Freighter to continue.
        </p>
      )}

      {error && (
        <p className="checkout-error" role="alert">
          {error}
        </p>
      )}

      <div className="checkout-actions">
        <button type="button" onClick={handleClose} disabled={loading}>
          Cancel
        </button>
        <button
          type="button"
          onClick={handlePay}
          disabled={loading || (method === PAY_FREIGHTER && networkMismatch)}
        >
          {loading ? 'Processing…' : 'Pay'}
        </button>
      </div>
    </div>
  );
}
