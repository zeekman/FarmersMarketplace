const path = require('path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const parseList = (value, fallback = []) => {
  if (!value) return fallback;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
};

const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 5000,
  mongoUri: process.env.MONGO_URI || 'mongodb://localhost:27017/handsoff',
  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-me',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  stellar: {
    network: process.env.STELLAR_NETWORK || 'testnet',
    horizonUrl: process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
    networkPassphrase:
      process.env.NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
    escrowContractId: process.env.ESCROW_CONTRACT_ID || '',
    platformPublicKey: process.env.PLATFORM_PUBLIC_KEY || '',
    platformSecretKey: process.env.PLATFORM_SECRET_KEY || '',
  },
  // Assets accepted at checkout via path payments. `native` is always allowed.
  // Format: comma-separated list of `CODE:ISSUER` entries, e.g.
  // PAY_ASSET_ALLOWLIST=USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
  payAssetAllowlist: parseList(process.env.PAY_ASSET_ALLOWLIST, []),
  // Slippage cap applied to path-payment estimates: max_send = estimate * (1 + slippage).
  pathPaymentSlippage: parseFloat(process.env.PATH_PAYMENT_SLIPPAGE || '0.01'),
  // Price quotes expire after this many seconds; clients must re-quote afterwards.
  quoteTtlSeconds: parseInt(process.env.QUOTE_TTL_SECONDS, 10) || 30,
  corsOrigin: process.env.CORS_ORIGIN || '*',
  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 100,
  },
};

module.exports = config;
