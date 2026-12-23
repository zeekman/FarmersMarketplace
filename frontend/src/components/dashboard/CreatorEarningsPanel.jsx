/**
 * CreatorEarningsPanel
 *
 * Displays per-token claimable and lifetime earned balances, a per-token claim
 * flow with confirmation (amount + network fee) and pending/success/failure
 * feedback, the contract paused state, and a paginated credit/claim history
 * table sourced from the backend contract-events endpoint.
 */
import React, { useEffect, useState } from 'react';

const s = {
  card: { background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 8px #0001' },
  btn: {
    background: '#2d6a4f',
    color: '#fff',
    border: 'none',
    borderRadius: 8,
    padding: '10px 20px',
    cursor: 'pointer',
    fontWeight: 600,
    minHeight: 44,
  },
  btnGhost: {
    background: '#fff',
    color: '#2d6a4f',
    border: '1px solid #2d6a4f',
    borderRadius: 8,
    padding: '8px 16px',
    cursor: 'pointer',
    fontWeight: 600,
    minHeight: 40,
  },
  msg: { padding: '10px 14px', borderRadius: 8, marginBottom: 12, fontSize: 14 },
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: '10px 0',
    borderBottom: '1px solid #eee',
  },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 13, marginTop: 8 },
  th: { textAlign: 'left', padding: '8px 6px', color: '#666', borderBottom: '1px solid #ddd' },
  td: { padding: '8px 6px', borderBottom: '1px solid #f2f2f2' },
};

/** Contract error codes (contracts/creator-earnings) → translated messages. */
const CONTRACT_ERRORS = {
  InvalidFeeBps: 'The platform fee configuration is invalid.',
  InvalidAmount: 'The credited amount is invalid.',
  ZeroBalance: 'There is no balance available to claim.',
  NotInitialised: 'The earnings contract has not been initialised yet.',
  BatchTooLarge: 'Too many entries in a single batch.',
  Paused: 'Claiming is disabled while the contract is paused.',
  InvalidWasmHash: 'The contract upgrade hash is invalid.',
  CreatorIsPlatform: 'This account cannot earn from itself.',
  AlreadyInitialized: 'The earnings contract is already initialised.',
  NoPendingAdmin: 'There is no pending admin transfer.',
  AdminProposalExpired: 'The pending admin transfer has expired.',
};

const FALLBACK_ERROR = 'Claim failed. Please try again.';

/** Maps a contract error code or message to a human-readable, translated string. */
export function translateContractError(error) {
  if (!error) return FALLBACK_ERROR;
  const raw = typeof error === 'string' ? error : error.code || error.message || '';
  const key = Object.keys(CONTRACT_ERRORS).find((name) => raw.includes(name));
  return key ? CONTRACT_ERRORS[key] : FALLBACK_ERROR;
}

/** Normalises the various shapes the API may return into a token list. */
function normaliseTokens(earnings) {
  if (!earnings) return [];
  if (Array.isArray(earnings.tokens) && earnings.tokens.length > 0) {
    return earnings.tokens.map((t) => ({
      symbol: t.symbol || t.token || 'XLM',
      claimable: Number(t.claimable ?? t.balance ?? 0),
      lifetime: Number(t.lifetime ?? t.lifetime_earned ?? 0),
    }));
  }
  return [
    {
      symbol: earnings.symbol || 'XLM',
      claimable: Number(earnings.balance ?? 0),
      lifetime: Number(earnings.lifetime ?? earnings.lifetime_earned ?? 0),
    },
  ];
}

/**
 * @param {object}        props
 * @param {object|null}   props.earnings   - Earnings object (`balance`, optional `tokens[]`), or null while loading
 * @param {boolean}       props.claiming   - True while a claim request is in-flight
 * @param {object|null}   props.claimMsg   - Feedback message { type: 'ok'|'err', text: string, txHash?: string }
 * @param {function}      props.onClaim    - Called with the token symbol when the user confirms a claim
 * @param {boolean}       props.paused     - True when the contract is paused (set_paused)
 * @param {number}        props.fee        - Estimated network fee for a claim, in XLM
 * @param {object|null}   props.history    - { rows: [], page, totalPages } from the events endpoint
 * @param {function}      props.onPage     - Called with the requested history page number
 */
export default function CreatorEarningsPanel({
  earnings,
  claiming,
  claimMsg,
  onClaim,
  paused = false,
  fee = 0,
  history = null,
  onPage,
}) {
  const tokens = normaliseTokens(earnings);
  const [confirmToken, setConfirmToken] = useState(null);

  // Close the confirmation dialog once the claim settles.
  useEffect(() => {
    if (!claiming && claimMsg) setConfirmToken(null);
  }, [claiming, claimMsg]);

  const pendingToken = confirmToken && tokens.find((t) => t.symbol === confirmToken);
  const rows = history?.rows || [];
  const page = history?.page || 1;
  const totalPages = history?.totalPages || 1;

  return (
    <div style={{ ...s.card, marginBottom: 24 }}>
      <h3 style={{ marginBottom: 12, color: '#333' }}>💰 Creator Earnings</h3>

      {paused && (
        <div
          role="alert"
          style={{ ...s.msg, background: '#fff4e5', color: '#8a5a00', border: '1px solid #f0c36d' }}
        >
          The earnings contract is paused. Claiming is temporarily disabled.
        </div>
      )}

      {tokens.length === 0 && (
        <div style={{ fontSize: 28, fontWeight: 700, color: '#2d6a4f' }}>- XLM</div>
      )}

      {tokens.map((token) => {
        const canClaim = !paused && token.claimable > 0;
        return (
          <div key={token.symbol} style={s.row}>
            <div>
              <div style={{ fontSize: 22, fontWeight: 700, color: '#2d6a4f' }}>
                {token.claimable.toFixed(2)} {token.symbol}
              </div>
              <div style={{ fontSize: 12, color: '#888' }}>
                Claimable · Lifetime earned {token.lifetime.toFixed(2)} {token.symbol}
              </div>
            </div>
            <button
              style={{ ...s.btn, opacity: !canClaim ? 0.5 : 1 }}
              disabled={claiming || !canClaim}
              onClick={() => setConfirmToken(token.symbol)}
            >
              {claiming && confirmToken === token.symbol ? 'Claiming...' : `Claim ${token.symbol}`}
            </button>
          </div>
        );
      })}

      {pendingToken && (
        <div
          role="dialog"
          aria-label="Confirm claim"
          style={{ ...s.msg, marginTop: 12, background: '#f6f6f6', color: '#333' }}
        >
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            Claim {pendingToken.claimable.toFixed(2)} {pendingToken.symbol}?
          </div>
          <div style={{ fontSize: 13, color: '#666' }}>
            Estimated network fee: {Number(fee || 0).toFixed(4)} XLM
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button
              style={s.btn}
              disabled={claiming}
              onClick={() => onClaim?.(pendingToken.symbol)}
            >
              {claiming ? 'Claiming...' : 'Confirm claim'}
            </button>
            <button
              style={s.btnGhost}
              disabled={claiming}
              onClick={() => setConfirmToken(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {claimMsg && (
        <div
          role="status"
          style={{
            ...s.msg,
            marginTop: 12,
            background: claimMsg.type === 'ok' ? '#d8f3dc' : '#fee',
            color: claimMsg.type === 'ok' ? '#2d6a4f' : '#c0392b',
          }}
        >
          {claimMsg.text}
          {claimMsg.txHash && (
            <>
              {' '}
              <a
                href={`https://stellar.expert/explorer/testnet/tx/${claimMsg.txHash}`}
                target="_blank"
                rel="noreferrer"
              >
                View transaction
              </a>
            </>
          )}
        </div>
      )}

      <h4 style={{ marginTop: 20, marginBottom: 4, color: '#333' }}>History</h4>
      {rows.length === 0 ? (
        <div style={{ fontSize: 13, color: '#888' }}>No credits or claims yet.</div>
      ) : (
        <table style={s.table}>
          <thead>
            <tr>
              <th style={s.th}>Type</th>
              <th style={s.th}>Amount</th>
              <th style={s.th}>Token</th>
              <th style={s.th}>Date</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={row.id ?? `${row.type}-${i}`}>
                <td style={s.td}>{row.type === 'claim' ? 'Claim' : 'Credit'}</td>
                <td style={s.td}>{Number(row.amount ?? 0).toFixed(2)}</td>
                <td style={s.td}>{row.token || row.symbol || 'XLM'}</td>
                <td style={s.td}>{row.created_at ? new Date(row.created_at).toLocaleString() : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {totalPages > 1 && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
          <button
            style={s.btnGhost}
            disabled={page <= 1}
            onClick={() => onPage?.(page - 1)}
          >
            Previous
          </button>
          <span style={{ fontSize: 13, color: '#666' }}>
            Page {page} of {totalPages}
          </span>
          <button
            style={s.btnGhost}
            disabled={page >= totalPages}
            onClick={() => onPage?.(page + 1)}
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}
