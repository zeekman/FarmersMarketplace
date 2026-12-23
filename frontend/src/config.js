// Application configuration
// Values can be overridden via environment variables at build time.

const env = (typeof import.meta !== 'undefined' && import.meta.env) || {};

export const API_BASE_URL = env.VITE_API_BASE_URL || '/api';

export const STELLAR_NETWORK = env.VITE_STELLAR_NETWORK || 'testnet';

export const IS_TESTNET = STELLAR_NETWORK !== 'public';

// Escrow auto-release window (days) used in checkout review terms.
export const AUTO_RELEASE_DAYS = Number(env.VITE_AUTO_RELEASE_DAYS || 7);

// Quote validity window for path-payment quotes (seconds).
export const QUOTE_TTL_SECONDS = Number(env.VITE_QUOTE_TTL_SECONDS || 30);

// Default slippage tolerance (basis points) for path-payment max-send.
export const DEFAULT_SLIPPAGE_BPS = Number(env.VITE_SLIPPAGE_BPS || 50);

export default {
  API_BASE_URL,
  STELLAR_NETWORK,
  IS_TESTNET,
  AUTO_RELEASE_DAYS,
  QUOTE_TTL_SECONDS,
  DEFAULT_SLIPPAGE_BPS,
};
