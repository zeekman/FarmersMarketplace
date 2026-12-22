import { useEffect, useState } from 'react';
import { useNetwork } from '../../context/NetworkContext';
import {
  connectFreighter,
  getFreighterAddress,
  isFreighterInstalled,
  getFreighterNetwork,
  signFreighterTransaction,
} from '../../utils/freighter';

const STORAGE_KEY = 'freighter_connected';

/**
 * FreighterConnect
 *
 * Connects a non-custodial Freighter wallet and exposes a checkout option
 * that pays from the buyer's own wallet via the backend's unsigned-XDR
 * prepare/submit endpoints.
 */
export default function FreighterConnect({ orderId, onPaid, onCancel }) {
  const { network, networkPassphrase } = useNetwork();
  const [address, setAddress] = useState(null);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [showReview, setShowReview] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!isFreighterInstalled()) return;
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return;
      try {
        const addr = await getFreighterAddress();
        if (!cancelled && addr) {
          setAddress(addr);
          setConnected(true);
        }
      } catch {
        // ignore stale connection
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleConnect = async () => {
    setError(null);
    try {
      const addr = await connectFreighter();
      if (!addr) {
        setError('Freighter connection was rejected.');
        return;
      }
      localStorage.setItem(STORAGE_KEY, '1');
      setAddress(addr);
      setConnected(true);
    } catch (err) {
      setError(err?.message || 'Unable to connect Freighter.');
    }
  };

  const handleDisconnect = () => {
    localStorage.removeItem(STORAGE_KEY);
    setAddress(null);
    setConnected(false);
    setShowReview(false);
  };

  const handlePayWithFreighter = async () => {
    setError(null);
    setBusy(true);
    try {
      // Detect network mismatch before asking Freighter to sign.
      const freighterNetwork = await getFreighterNetwork();
      if (freighterNetwork && freighterNetwork !== network) {
        setError(
          `Freighter is on ${freighterNetwork}, but this app is on ${network}. ` +
            'Switch Freighter to the correct network and try again.'
        );
        return;
      }

      const prepareRes = await fetch(`/orders/${orderId}/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address }),
      });
      if (!prepareRes.ok) {
        throw new Error('Failed to prepare transaction.');
      }
      const { xdr } = await prepareRes.json();

      let signedXdr;
      try {
        signedXdr = await signFreighterTransaction(xdr, networkPassphrase);
      } catch (signErr) {
        // User rejected the signature in Freighter: return to review modal
        // without surfacing an error toast storm.
        if (signErr?.code === 'SIGN_REJECTED' || /reject|denied|cancel/i.test(signErr?.message || '')) {
          setShowReview(true);
          return;
        }
        throw signErr;
      }

      const submitRes = await fetch(`/orders/${orderId}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ xdr: signedXdr }),
      });
      if (!submitRes.ok) {
        throw new Error('Failed to submit transaction.');
      }
      const result = await submitRes.json();
      onPaid?.(result);
    } catch (err) {
      setError(err?.message || 'Payment failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="freighter-connect">
      {!connected ? (
        <button type="button" onClick={handleConnect}>
          Connect Freighter
        </button>
      ) : (
        <div className="freighter-connected">
          <span className="freighter-address">{address}</span>
          <button type="button" onClick={handleDisconnect}>
            Disconnect
          </button>
        </div>
      )}

      {error && (
        <p className="freighter-error" role="alert">
          {error}
        </p>
      )}

      {connected && address && (
        <div className="checkout-options">
          <button
            type="button"
            disabled={busy}
            onClick={() => onPayWithPlatform?.()}
          >
            Pay with platform wallet
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setShowReview(true)}
          >
            Pay with Freighter
          </button>
        </div>
      )}

      {showReview && (
        <div className="freighter-review" role="dialog" aria-label="Review payment">
          <p>Review your payment before signing in Freighter.</p>
          <button
            type="button"
            disabled={busy}
            onClick={handlePayWithFreighter}
          >
            {busy ? 'Waiting for Freighter…' : 'Sign & Pay'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setShowReview(false);
              onCancel?.();
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
