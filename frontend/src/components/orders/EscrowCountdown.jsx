import React, { useEffect, useRef, useState } from 'react';
import { getRemaining } from '../FlashSaleCountdown';
import { useNetwork } from '../../context/NetworkContext';

/** Escrow states surfaced to the buyer (#1910). */
export const ESCROW_STATES = ['held', 'disputed', 'released', 'refunded', 'streaming'];

const STATE_LABEL = {
  held: 'Held',
  disputed: 'Disputed',
  released: 'Released',
  refunded: 'Refunded',
  streaming: 'Streaming',
};

/** Normalises the many backend spellings onto the five user-facing states. */
export function escrowStateOf(order = {}) {
  const raw = String(order.escrow_state || order.escrow_status || '').toLowerCase();
  if (raw === 'disputed' || order.dispute_id) return 'disputed';
  if (raw === 'released' || raw === 'claimed') return 'released';
  if (raw === 'refunded' || raw === 'refund') return 'refunded';
  if (raw === 'streaming' || order.streaming) return 'streaming';
  if (raw === 'held' || raw === 'funded' || raw === 'active') return 'held';
  return null;
}

/** Exact auto-release time in the viewer's own time zone. */
export function formatLocalTime(unixSeconds) {
  if (unixSeconds == null) return null;
  const d = new Date(Number(unixSeconds) * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

/**
 * Which actions the buyer may take, given the escrow state and the clock.
 * `nowMs` is server-corrected (see `serverNow`).
 */
export function availableActions({ state, autoReleaseUnix, timeoutUnix, shipped, nowMs }) {
  const autoReleaseMs = autoReleaseUnix != null ? Number(autoReleaseUnix) * 1000 : null;
  const timeoutMs = timeoutUnix != null ? Number(timeoutUnix) * 1000 : null;
  const beforeAutoRelease = autoReleaseMs == null || nowMs < autoReleaseMs;
  const afterTimeout = timeoutMs != null && nowMs >= timeoutMs;
  return {
    confirmDelivery: state === 'held' && beforeAutoRelease,
    openDispute: state === 'held' && beforeAutoRelease,
    claimRefund: state === 'held' && afterTimeout && !shipped,
  };
}

/** Server-corrected "now" so a skewed client clock cannot mis-time the countdown. */
export function serverNow(serverOffsetMs = 0) {
  return Date.now() + serverOffsetMs;
}

// Refund-window messages are announced only when one of these is crossed, never per tick (#1502).
const REFUND_THRESHOLDS = [
  { seconds: 86400, message: 'Refunds open in 1 day' },
  { seconds: 3600, message: 'Refunds open in 1 hour' },
];

/** "2d 4h", "5d", "3h 10m", "45m". Minute resolution matches the once-a-minute tick. */
export function formatSpan(totalSeconds) {
  const d = Math.floor(totalSeconds / 86400);
  const h = Math.floor((totalSeconds % 86400) / 3600);
  const m = Math.max(1, Math.floor((totalSeconds % 3600) / 60));
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/**
 * Soroban escrow timing for a buyer. Unix-second fields come straight from the
 * order API (pg BIGINT may arrive as a string, so they are coerced here).
 */
export default function EscrowCountdown({
  timeoutUnix,
  autoReleaseUnix,
  releaseAfterUnix,
  onRefund,
  refunding = false,
  state,
  shipped = false,
  serverOffsetMs = 0,
  onConfirmDelivery,
  confirming = false,
  onOpenDispute,
  onExpire,
  escrowTxHash,
  contractId,
}) {
  const { explorerUrl } = useNetwork();
  const [, setTick] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const [confirmingStep, setConfirmingStep] = useState(null);
  const prevSecondsRef = useRef(null);
  const expiredRef = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 60000);
    return () => clearInterval(timer);
  }, []);

  const nowMs = serverNow(serverOffsetMs);
  const remainingTo = (unix) => {
    const diff = Math.max(0, Number(unix) * 1000 - nowMs);
    const totalSeconds = Math.floor(diff / 1000);
    return { diff, totalSeconds };
  };

  const refund = remainingTo(timeoutUnix);
  const refundOpen = refund.diff <= 0;
  const refundOpensAt = formatLocalTime(timeoutUnix);

  const autoRelease = autoReleaseUnix ? remainingTo(autoReleaseUnix) : null;
  const releaseAfter = releaseAfterUnix ? remainingTo(releaseAfterUnix) : null;
  const autoReleaseAt = formatLocalTime(autoReleaseUnix);

  // Refresh order data once the countdown hits zero (#1910).
  useEffect(() => {
    if (expiredRef.current) return;
    if (autoRelease && autoRelease.diff <= 0) {
      expiredRef.current = true;
      onExpire?.();
    }
  }, [autoRelease?.diff, onExpire]);

  const resolvedState = state || 'held';
  const actions = availableActions({
    state: resolvedState,
    autoReleaseUnix,
    timeoutUnix,
    shipped,
    nowMs,
  });

  useEffect(() => {
    const prev = prevSecondsRef.current;
    prevSecondsRef.current = refund.totalSeconds;
    if (prev === null) return;
    const crossed = REFUND_THRESHOLDS.filter((t) => prev > t.seconds && refund.totalSeconds <= t.seconds);
    if (prev > 0 && refund.totalSeconds <= 0) setAnnouncement('Refund is now available');
    else if (crossed.length) setAnnouncement(crossed[crossed.length - 1].message);
  }, [refund.totalSeconds]);

  const autoRelease = autoReleaseUnix ? getRemaining(new Date(Number(autoReleaseUnix) * 1000)) : null;
  const releaseAfter = releaseAfterUnix ? getRemaining(new Date(Number(releaseAfterUnix) * 1000)) : null;

  return (
    <div style={{ fontSize: 12, color: '#555', marginTop: 6 }}>
      <div>{refundOpen ? 'Refund available now' : `Refund available in ${formatSpan(refund.totalSeconds)}`}</div>
      {autoRelease && (
        <div>
          {autoRelease.diff > 0
            ? `Auto-releases to farmer in ${formatSpan(autoRelease.totalSeconds)}`
            : 'Auto-release is open to anyone now'}
        </div>
      )}
      {releaseAfter && releaseAfter.diff > 0 && (
        <div>Releasable after {new Date(Number(releaseAfterUnix) * 1000).toLocaleString()}</div>
      )}
      <button
        type="button"
        onClick={onRefund}
        disabled={!refundOpen || refunding}
        title={refundOpen ? undefined : `Refunds open at the escrow timeout: ${refundOpensAt}`}
        style={{
          marginTop: 6,
          fontSize: 12,
          padding: '5px 14px',
          borderRadius: 8,
          border: '1px solid #c0392b',
          cursor: !refundOpen || refunding ? 'not-allowed' : 'pointer',
          background: '#fff',
          color: '#c0392b',
          fontWeight: 600,
          opacity: refundOpen ? 1 : 0.5,
        }}
      >
        {refunding ? 'Refunding...' : '↩️ Refund'}
      </button>
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </div>
  );
}
