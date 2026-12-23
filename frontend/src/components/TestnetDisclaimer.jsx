import React from 'react';

/**
 * Banner shown on testnet orders to make clear that no real funds are involved.
 * Renders nothing when the current network is not testnet.
 */
export default function TestnetDisclaimer({ network, className = '' }) {
  const isTestnet =
    typeof network === 'string' && network.toLowerCase().includes('testnet');

  if (!isTestnet) return null;

  return (
    <div
      role="status"
      className={`testnet-disclaimer ${className}`.trim()}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '0.5rem',
        padding: '0.5rem 0.75rem',
        borderRadius: '0.375rem',
        border: '1px solid #f0b429',
        background: '#fffbea',
        color: '#7c5e00',
        fontSize: '0.875rem',
        fontWeight: 500,
      }}
    >
      <span aria-hidden="true">⚠️</span>
      <span>Testnet — no real funds</span>
    </div>
  );
}
