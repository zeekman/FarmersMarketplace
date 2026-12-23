'use strict';

const StellarSdk = require('@stellar/stellar-sdk');

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE || StellarSdk.Networks.TESTNET;

// Configurable slippage cap applied to the estimated send amount.
const SLIPPAGE = Number(process.env.PATH_PAYMENT_SLIPPAGE || 0.01);

// Price quotes expire after 30s; the client must re-quote after that.
const QUOTE_TTL_MS = 30 * 1000;

// Allow-list of assets buyers may pay with. `native` is always allowed.
// Format: comma-separated `CODE:ISSUER` entries, e.g.
// "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
const ALLOWED_PAY_ASSETS = (process.env.ALLOWED_PAY_ASSETS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const server = new StellarSdk.Horizon.Server(HORIZON_URL);

/**
 * Parse a `pay_asset` string into a Stellar Asset.
 * Accepts `native` or `CODE:ISSUER`.
 * Returns null when the value is malformed.
 */
function parseAsset(value) {
  if (!value || typeof value !== 'string') return null;
  if (value === 'native') return StellarSdk.Asset.native();
  const parts = value.split(':');
  if (parts.length !== 2) return null;
  const [code, issuer] = parts;
  if (!code || !issuer) return null;
  try {
    return new StellarSdk.Asset(code, issuer);
  } catch (err) {
    return null;
  }
}

/**
 * Validate a `pay_asset` against the configured allow-list.
 * Returns the parsed Asset or null when not allowed.
 */
function resolveAllowedPayAsset(value) {
  if (!value) return null;
  if (value === 'native') return StellarSdk.Asset.native();
  if (!ALLOWED_PAY_ASSETS.includes(value)) return null;
  return parseAsset(value);
}

/**
 * Ask Horizon for the best strict-receive path from `payAsset` to `destAsset`.
 * Returns { sourceAmount, path, quoteExpiresAt } or null when no path exists.
 */
async function findStrictReceivePath({ payAsset, destAsset, destAmount, destination }) {
  const response = await server
    .strictReceivePaths([payAsset], destAsset, destAmount)
    .call();

  const records = (response && response.records) || [];
  if (records.length === 0) return null;

  // Horizon returns records sorted by source_amount ascending; pick the cheapest.
  const best = records.reduce((min, rec) =>
    Number(rec.source_amount) < Number(min.source_amount) ? rec : min
  );

  const estimate = Number(best.source_amount);
  const maxSend = estimate * (1 + SLIPPAGE);

  return {
    sourceAmount: estimate.toFixed(7),
    maxSend: maxSend.toFixed(7),
    path: (best.path || []).map((p) =>
      p.asset_type === 'native'
        ? StellarSdk.Asset.native()
        : new StellarSdk.Asset(p.asset_code, p.asset_issuer)
    ),
    destination,
    quoteExpiresAt: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
  };
}

/**
 * Build and submit a pathPaymentStrictReceive transaction.
 * The farmer receives `destAmount` of `destAsset`; the buyer sends at most
 * `maxSend` of `payAsset`.
 */
async function submitPathPayment({
  sourceSecret,
  payAsset,
  destAsset,
  destAmount,
  destination,
  maxSend,
  path = [],
}) {
  const sourceKeypair = StellarSdk.Keypair.fromSecret(sourceSecret);
  const account = await server.loadAccount(sourceKeypair.publicKey());

  const transaction = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.pathPaymentStrictReceive({
        sendAsset: payAsset,
        sendMax: maxSend,
        destination,
        destAsset,
        destAmount,
        path,
      })
    )
    .setTimeout(30)
    .build();

  transaction.sign(sourceKeypair);
  return server.submitTransaction(transaction);
}

module.exports = {
  HORIZON_URL,
  NETWORK_PASSPHRASE,
  SLIPPAGE,
  QUOTE_TTL_MS,
  ALLOWED_PAY_ASSETS,
  parseAsset,
  resolveAllowedPayAsset,
  findStrictReceivePath,
  submitPathPayment,
};
