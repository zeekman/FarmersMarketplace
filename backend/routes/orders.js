const express = require('express');
const router = express.Router();
const StellarSdk = require('@stellar/stellar-sdk');

const HORIZON_URL = process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE = process.env.NETWORK_PASSPHRASE || StellarSdk.Networks.TESTNET;
const SLIPPAGE = parseFloat(process.env.PATH_PAYMENT_SLIPPAGE || '0.01');
const QUOTE_TTL_MS = 30 * 1000;

// Allow-list of accepted payment assets. Format: 'native' or 'CODE:ISSUER'.
const ALLOWED_PAY_ASSETS = (process.env.ALLOWED_PAY_ASSETS || 'native')
  .split(',')
  .map((a) => a.trim())
  .filter(Boolean);

const server = new StellarSdk.Horizon.Server(HORIZON_URL);

// In-memory quote store: quoteId -> { orderId, payAsset, destAsset, destAmount, maxSend, expiresAt }
const quotes = new Map();

function parseAsset(assetStr) {
  if (!assetStr || assetStr === 'native') {
    return StellarSdk.Asset.native();
  }
  const parts = assetStr.split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Invalid asset format, expected native or CODE:ISSUER');
  }
  return new StellarSdk.Asset(parts[0], parts[1]);
}

function isAllowedPayAsset(assetStr) {
  return ALLOWED_PAY_ASSETS.includes(assetStr);
}

function pruneExpiredQuotes() {
  const now = Date.now();
  for (const [id, q] of quotes.entries()) {
    if (q.expiresAt <= now) quotes.delete(id);
  }
}

/**
 * POST /api/orders
 * Body: { items, pay_asset? }
 * Products are priced in XLM. If pay_asset is provided and not native, we quote a
 * pathPaymentStrictReceive from pay_asset -> XLM so the farmer still receives XLM.
 */
router.post('/', async (req, res) => {
  try {
    const { items, pay_asset } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items_required' });
    }

    const payAssetStr = pay_asset || 'native';
    if (!isAllowedPayAsset(payAssetStr)) {
      return res.status(400).json({ error: 'unsupported_pay_asset' });
    }

    // Total price in XLM (stroops). Products are priced in XLM.
    const totalXlm = items.reduce((sum, it) => sum + Number(it.price_xlm || 0) * Number(it.quantity || 1), 0);
    if (!(totalXlm > 0)) {
      return res.status(400).json({ error: 'invalid_total' });
    }

    const destAsset = StellarSdk.Asset.native();
    const destAmount = StellarSdk.StellarToml.Resolver ? totalXlm : totalXlm; // XLM amount

    // Native payment: no path needed.
    if (payAssetStr === 'native') {
      return res.status(201).json({
        order: { items, total_xlm: totalXlm, pay_asset: 'native' },
        payment: { type: 'native', amount: totalXlm },
      });
    }

    const payAsset = parseAsset(payAssetStr);

    // Ask Horizon for the best strict-receive path: buyer sends payAsset, farmer receives XLM.
    let paths;
    try {
      paths = await server
        .strictReceivePaths([payAsset], destAsset, destAmount.toString())
        .call();
    } catch (err) {
      return res.status(502).json({ error: 'horizon_unavailable' });
    }

    const records = (paths && paths.records) || [];
    if (records.length === 0) {
      return res.status(422).json({ error: 'no_payment_path' });
    }

    // Best path = lowest source_amount.
    const best = records.reduce((min, r) =>
      Number(r.source_amount) < Number(min.source_amount) ? r : min
    );

    const estimate = Number(best.source_amount);
    const maxSend = estimate * (1 + SLIPPAGE);

    const quoteId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const expiresAt = Date.now() + QUOTE_TTL_MS;
    pruneExpiredQuotes();
    quotes.set(quoteId, {
      payAsset: payAssetStr,
      destAsset: 'native',
      destAmount: totalXlm,
      estimate,
      maxSend,
      expiresAt,
    });

    return res.status(201).json({
      order: { items, total_xlm: totalXlm, pay_asset: payAssetStr },
      quote: {
        id: quoteId,
        pay_asset: payAssetStr,
        dest_asset: 'native',
        dest_amount: totalXlm,
        estimate,
        max_send: maxSend,
        slippage: SLIPPAGE,
        expires_at: new Date(expiresAt).toISOString(),
        ttl_seconds: QUOTE_TTL_MS / 1000,
      },
      payment: {
        type: 'path_payment_strict_receive',
        source_asset: payAssetStr,
        destination_asset: 'native',
        destination_amount: totalXlm,
        max_send: maxSend,
        path: (best.path || []).map((p) => (p.asset_type === 'native' ? 'native' : `${p.asset_code}:${p.asset_issuer}`)),
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'order_failed', message: err.message });
  }
});

/**
 * GET /api/orders/path-estimate
 * Query: pay_asset, dest_amount (XLM)
 * Returns a quote that expires after 30s. Client must re-quote after expiry.
 */
router.get('/path-estimate', async (req, res) => {
  try {
    const { pay_asset, dest_amount } = req.query;
    const payAssetStr = pay_asset || 'native';
    if (!isAllowedPayAsset(payAssetStr)) {
      return res.status(400).json({ error: 'unsupported_pay_asset' });
    }
    const destAmount = Number(dest_amount);
    if (!(destAmount > 0)) {
      return res.status(400).json({ error: 'invalid_dest_amount' });
    }

    if (payAssetStr === 'native') {
      return res.json({
        pay_asset: 'native',
        dest_asset: 'native',
        dest_amount: destAmount,
        estimate: destAmount,
        max_send: destAmount,
        expires_at: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
        ttl_seconds: QUOTE_TTL_MS / 1000,
      });
    }

    const payAsset = parseAsset(payAssetStr);
    const destAsset = StellarSdk.Asset.native();

    let paths;
    try {
      paths = await server
        .strictReceivePaths([payAsset], destAsset, destAmount.toString())
        .call();
    } catch (err) {
      return res.status(502).json({ error: 'horizon_unavailable' });
    }

    const records = (paths && paths.records) || [];
    if (records.length === 0) {
      return res.status(422).json({ error: 'no_payment_path' });
    }

    const best = records.reduce((min, r) =>
      Number(r.source_amount) < Number(min.source_amount) ? r : min
    );
    const estimate = Number(best.source_amount);
    const maxSend = estimate * (1 + SLIPPAGE);

    return res.json({
      pay_asset: payAssetStr,
      dest_asset: 'native',
      dest_amount: destAmount,
      estimate,
      max_send: maxSend,
      slippage: SLIPPAGE,
      expires_at: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
      ttl_seconds: QUOTE_TTL_MS / 1000,
    });
  } catch (err) {
    return res.status(500).json({ error: 'estimate_failed', message: err.message });
  }
});

/**
 * POST /api/orders/:id/pay
 * Body: { quote_id, source_account, secret? }
 * Submits a pathPaymentStrictReceive using the quoted max_send.
 * Escrow approach: the escrow contract accepts the converted XLM (native) amount,
 * so the farmer always receives XLM regardless of the buyer's asset.
 */
router.post('/:id/pay', async (req, res) => {
  try {
    const { quote_id, source_account, secret } = req.body || {};
    if (!quote_id || !source_account) {
      return res.status(400).json({ error: 'quote_id_and_source_account_required' });
    }

    const quote = quotes.get(quote_id);
    if (!quote) {
      return res.status(404).json({ error: 'quote_not_found' });
    }
    if (quote.expiresAt <= Date.now()) {
      quotes.delete(quote_id);
      return res.status(410).json({ error: 'quote_expired', message: 'Re-quote required' });
    }

    const sourceAsset = parseAsset(quote.payAsset);
    const destAsset = StellarSdk.Asset.native();

    // Re-fetch best path to build the operation.
    let paths;
    try {
      paths = await server
        .strictReceivePaths([sourceAsset], destAsset, quote.destAmount.toString())
        .call();
    } catch (err) {
      return res.status(502).json({ error: 'horizon_unavailable' });
    }
    const records = (paths && paths.records) || [];
    if (records.length === 0) {
      return res.status(422).json({ error: 'no_payment_path' });
    }
    const best = records.reduce((min, r) =>
      Number(r.source_amount) < Number(min.source_amount) ? r : min
    );

    const path = (best.path || []).map((p) =>
      p.asset_type === 'native' ? StellarSdk.Asset.native() : new StellarSdk.Asset(p.asset_code, p.asset_issuer)
    );

    const op = StellarSdk.Operation.pathPaymentStrictReceive({
      sendAsset: sourceAsset,
      sendMax: quote.maxSend.toFixed(7),
      destination: process.env.ESCROW_ACCOUNT || source_account,
      destAsset,
      destAmount: quote.destAmount.toFixed(7),
      path,
    });

    // If a secret is provided, sign and submit; otherwise return the XDR for client signing.
    if (secret) {
      const sourceKeypair = StellarSdk.Keypair.fromSecret(secret);
      const account = await server.loadAccount(sourceKeypair.publicKey());
      const tx = new StellarSdk.TransactionBuilder(account, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(op)
        .setTimeout(30)
        .build();
      tx.sign(sourceKeypair);
      const result = await server.submitTransaction(tx);
      quotes.delete(quote_id);
      return res.json({ status: 'submitted', hash: result.hash });
    }

    const account = await server.loadAccount(source_account);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(op)
      .setTimeout(30)
      .build();

    return res.json({ status: 'unsigned', xdr: tx.toXDR() });
  } catch (err) {
    return res.status(500).json({ error: 'payment_failed', message: err.message });
  }
});

module.exports = router;
