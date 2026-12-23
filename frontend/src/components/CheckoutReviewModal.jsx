import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../api/client';
import { useModalA11y } from '../hooks/useModalA11y';
import TestnetDisclaimer from './TestnetDisclaimer';

// Stellar base fee: 100 stroops per operation; a checkout is a single operation.
export const NETWORK_FEE_XLM = 0.00001;
// Minimum balance a Stellar account must keep (2 × 0.5 XLM base reserve),
// plus 0.5 XLM per subentry (trustline, offer, …).
export const BASE_RESERVE_XLM = 1;
export const SUBENTRY_RESERVE_XLM = 0.5;
// Path-payment quotes are valid for 30 seconds before we re-quote.
export const QUOTE_TTL_SECONDS = 30;

const xlm = (n) => `${Number(n).toFixed(7).replace(/0+$/, '').replace(/\.$/, '')} XLM`;

/**
 * "Review your order" step shown before Buy Now submits a real Stellar transaction
 * (FE-16). Nothing is placed until the buyer clicks Confirm & Pay; the parent passes
 * `submitting` so the confirm button stays disabled across double-clicks.
 *
 * Props:
 *   lines      – { unitPrice, tierPrice, quantity, unit, subtotal, couponDiscount,
 *                  couponCode, bundleDiscount, shipping, total }
 *   escrow     – boolean, order is held in escrow
 *   payingWith – optional label (e.g. "Freighter GABC…") for the paying account
 *   payAsset   – optional non-XLM asset code the buyer pays with (path payment)
 *   testnet    – boolean, show the testnet disclaimer banner
 *   blockedReason – non-empty disables Confirm & Pay with that explanation
 *   submitting, onConfirm, onCancel
 */
export default function CheckoutReviewModal({ lines, escrow, payingWith, payAsset, testnet, blockedReason, submitting, onConfirm, onCancel }) {
  const titleId = useId();
  const dialogRef = useModalA11y(true, onCancel);
  const [rate, setRate] = useState(null); // { usd, fetchedAt }
  const [balance, setBalance] = useState(null); // { balance, subentries }
  const [autoReleaseDays, setAutoReleaseDays] = useState(null);
  const [feePreview, setFeePreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState(null);
  const [pathEstimate, setPathEstimate] = useState(null);
  const [quoteSeconds, setQuoteSeconds] = useState(QUOTE_TTL_SECONDS);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const quoteRequestRef = useRef(0);

  const isNonXlm = Boolean(payAsset && String(payAsset).toUpperCase() !== 'XLM');

  useEffect(() => {
    let cancelled = false;
    api.getXlmRate()
      .then((r) => !cancelled && r?.rate && setRate({ usd: Number(r.rate), fetchedAt: r.fetchedAt || r.timestamp || new Date().toISOString() }))
      .catch(() => {});
    api.getWallet()
      .then((w) => !cancelled && setBalance({ balance: Number(w.balance ?? w.data?.balance ?? 0), subentries: Number(w.subentry_count ?? w.data?.subentry_count ?? 0) }))
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    api.getFeePreview(lines.total)
      .then((r) => {
        if (cancelled) return;
        setFeePreview(r || null);
        setAutoReleaseDays(r?.auto_release_days ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreviewError(err?.message || 'Could not load fee preview');
      })
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [lines.total]);

  const fetchPathEstimate = useCallback(() => {
    if (!isNonXlm) return;
    const requestId = ++quoteRequestRef.current;
    setQuoteLoading(true);
    api.getPathEstimate({ amount: lines.total, asset: payAsset })
      .then((r) => {
        if (requestId !== quoteRequestRef.current) return;
        setPathEstimate(r || null);
        setQuoteSeconds(QUOTE_TTL_SECONDS);
      })
      .catch(() => {
        if (requestId !== quoteRequestRef.current) return;
        setPathEstimate(null);
      })
      .finally(() => { if (requestId === quoteRequestRef.current) setQuoteLoading(false); });
  }, [isNonXlm, lines.total, payAsset]);

  useEffect(() => {
    if (!isNonXlm) {
      setPathEstimate(null);
      return undefined;
    }
    fetchPathEstimate();
    return undefined;
  }, [isNonXlm, fetchPathEstimate]);

  useEffect(() => {
    if (!isNonXlm || !pathEstimate) return undefined;
    const timer = setInterval(() => {
      setQuoteSeconds((s) => {
        if (s <= 1) {
          fetchPathEstimate();
          return QUOTE_TTL_SECONDS;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [isNonXlm, pathEstimate, fetchPathEstimate]);

  const preview = feePreview || {};
  const subtotal = Number(preview.subtotal ?? lines.subtotal ?? 0);
  const tierDiscount = Number(preview.tier_discount ?? preview.bundle_discount ?? lines.bundleDiscount ?? 0);
  const couponDiscount = Number(preview.coupon_discount ?? lines.couponDiscount ?? 0);
  const platformFee = Number(preview.platform_fee ?? 0);
  const networkFee = Number(preview.network_fee ?? NETWORK_FEE_XLM);
  const shipping = Number(preview.shipping ?? lines.shipping ?? 0);
  const grandTotal = Number(preview.total ?? (subtotal - tierDiscount - couponDiscount + platformFee + networkFee + shipping));

  const minReserve = balance ? BASE_RESERVE_XLM + balance.subentries * SUBENTRY_RESERVE_XLM : null;
  const remaining = balance ? balance.balance - grandTotal : null;
  const belowReserve = balance && !payingWith && remaining < minReserve;
  const autoReleaseDate = autoReleaseDays != null ? new Date(Date.now() + autoReleaseDays * 86_400_000) : null;
  const quoteStale = isNonXlm && (!pathEstimate || quoteSeconds <= 0);
  const disabled = submitting || Boolean(blockedReason) || previewLoading || Boolean(previewError) || quoteStale || quoteLoading;

  const row = (label, value, opts = {}) => (
    <tr key={label}>
      <td style={{ padding: '4px 0', color: opts.muted ? '#888' : '#444' }}>{label}</td>
      <td style={{ padding: '4px 0', textAlign: 'right', fontFamily: 'monospace', color: opts.color, fontWeight: opts.bold ? 700 : 400 }}>{value}</td>
    </tr>
  );

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}
      onMouseDown={(e) => e.target === e.currentTarget && !submitting && onCancel?.()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="checkout-review"
        style={{ background: '#fff', borderRadius: 12, padding: 24, maxWidth: 440, width: '100%', maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 4px 24px rgba(0,0,0,0.2)' }}>
        <h2 id={titleId} style={{ fontSize: 17, margin: '0 0 12px', color: '#222' }}>Review your order</h2>

        {testnet && <TestnetDisclaimer />}

        {previewLoading && (
          <div data-testid="fee-preview-loading" style={{ fontSize: 13, color: '#888', marginBottom: 8 }}>Loading fee breakdown…</div>
        )}
        {previewError && (
          <div role="alert" style={{ background: '#fff3cd', color: '#7a5800', borderRadius: 8, padding: '8px 12px', fontSize: 13, marginBottom: 8 }}>
            {previewError}
          </div>
        )}

        <table style={{ width: '100%', fontSize: 14, borderCollapse: 'collapse' }} aria-label="Price breakdown">
          <tbody>
            {row('Unit price', `${xlm(lines.unitPrice)} / ${lines.unit || 'unit'}`)}
            {lines.tierPrice != null && lines.tierPrice !== lines.unitPrice && row('Quantity tier price', `${xlm(lines.tierPrice)} / ${lines.unit || 'unit'}`)}
            {row('Quantity', String(lines.quantity))}
            {row('Subtotal', xlm(subtotal))}
            {tierDiscount > 0 && row('Tier / bundle discount', `−${xlm(tierDiscount)}`, { color: '#2d6a4f' })}
            {couponDiscount > 0 && row(`Coupon ${lines.couponCode || ''}`.trim(), `−${xlm(couponDiscount)}`, { color: '#2d6a4f' })}
            {row('Platform fee', xlm(platformFee))}
            {row('Stellar network fee', xlm(networkFee))}
            {row('Shipping', shipping > 0 ? xlm(shipping) : 'Free')}
            <tr><td colSpan={2} style={{ borderTop: '1px solid #eee', paddingTop: 4 }} /></tr>
            {row('Total', xlm(grandTotal), { bold: true })}
            {rate && row('≈ USD', `$${(grandTotal * rate.usd).toFixed(2)}`, { muted: true })}
          </tbody>
        </table>
        {rate && (
          <div style={{ fontSize: 11, color: '#888', textAlign: 'right' }}>
            Rate 1 XLM = ${rate.usd.toFixed(4)} as of {new Date(rate.fetchedAt).toLocaleString()}
          </div>
        )}

        {isNonXlm && (
          <div data-testid="path-payment-quote" style={{ marginTop: 12, fontSize: 13, color: '#444' }}>
            {quoteLoading && !pathEstimate ? (
              <div>Fetching {payAsset} quote…</div>
            ) : pathEstimate ? (
              <>
                <div>Send amount: <strong>{Number(pathEstimate.send_amount ?? pathEstimate.sendAmount ?? 0).toFixed(7)} {payAsset}</strong></div>
                <div>Max send with slippage: <strong>{Number(pathEstimate.max_send ?? pathEstimate.maxSend ?? 0).toFixed(7)} {payAsset}</strong></div>
                <div style={{ fontSize: 12, color: quoteSeconds <= 5 ? '#b42318' : '#888' }}>
                  Quote refreshes in {quoteSeconds}s
                </div>
              </>
            ) : (
              <div role="alert" style={{ color: '#b42318' }}>Quote unavailable — retrying…</div>
            )}
          </div>
        )}

        {payingWith && <div style={{ fontSize: 13, color: '#444', marginTop: 12 }}>Paying with {payingWith}</div>}

        {balance && !payingWith && (
          <div style={{ fontSize: 13, color: '#444', marginTop: 12 }}>
            Balance after purchase: <strong>{xlm(Math.max(remaining, 0))}</strong>
          </div>
        )}
        {belowReserve && (
          <div role="alert" style={{ background: '#fff3cd', color: '#7a5800', borderRadius: 8, padding: '8px 12px', fontSize: 13, marginTop: 8 }}>
            This would leave less than the {xlm(minReserve)} minimum reserve your Stellar account must hold,
            so the payment will likely fail.
          </div>
        )}

        {escrow && (
          <p style={{ fontSize: 13, color: '#444', margin: '12px 0 0' }}>
            🔒 Funds are held until you confirm delivery or {autoReleaseDays ?? 'N'} days pass (auto-release)
            {autoReleaseDate ? ` — on ${autoReleaseDate.toLocaleDateString()}` : ''}.
          </p>
        )}

        {blockedReason && <div role="alert" style={{ color: '#b42318', fontSize: 13, marginTop: 12 }}>{blockedReason}</div>}

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 20 }}>
          <button type="button" onClick={onCancel} disabled={submitting}
            style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: '#f0f0f0', color: '#333', fontWeight: 600, cursor: submitting ? 'not-allowed' : 'pointer' }}>
            Cancel
          </button>
          <button type="button" onClick={onConfirm} disabled={disabled} aria-busy={submitting}
            data-testid="confirm-pay-btn"
            style={{ padding: '9px 18px', borderRadius: 8, border: 'none', background: disabled ? '#ccc' : '#2d6a4f', color: '#fff', fontWeight: 600, cursor: disabled ? 'not-allowed' : 'pointer' }}>
            {submitting ? 'Processing…' : 'Confirm & Pay'}
          </button>
        </div>
      </div>
    </div>
  );
}
