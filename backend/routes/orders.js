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
const { haversineKm, pointInPolygon, isInsideDeliveryZone } = require('../utils/geocheck');

// In-memory fallback store used when no DB layer is injected. Keeps the route
// testable and lets the zone validation logic be exercised directly.
const orders = [];

function getFarmer(db, farmerId) {
  if (db && typeof db.getFarmer === 'function') return db.getFarmer(farmerId);
  if (db && db.farmers) return db.farmers.find((f) => String(f.id) === String(farmerId));
  return null;
}

function getBuyerAddress(db, buyerId, body) {
  if (body && body.delivery_address) return body.delivery_address;
  if (db && typeof db.getBuyerAddress === 'function') return db.getBuyerAddress(buyerId);
  if (db && db.buyers) {
    const b = db.buyers.find((x) => String(x.id) === String(buyerId));
    return b && b.address;
  }
  return null;
}

function parseLatLng(value) {
  if (!value) return null;
  if (typeof value === 'object') {
    const lat = Number(value.lat ?? value.latitude);
    const lng = Number(value.lng ?? value.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    return null;
  }
  if (typeof value === 'string') {
    const parts = value.split(',').map((p) => Number(p.trim()));
    if (parts.length === 2 && parts.every(Number.isFinite)) {
      return { lat: parts[0], lng: parts[1] };
    }
  }
  return null;
}

function validateDeliveryZone(farmer, buyerAddress, fulfillment) {
  if (fulfillment === 'pickup') return { ok: true, reason: 'pickup' };

  const buyerPoint = parseLatLng(buyerAddress);
  if (!buyerPoint) {
    return { ok: false, reason: 'Buyer address coordinates are required for delivery orders.' };
  }

  if (!farmer) {
    return { ok: false, reason: 'Farmer not found.' };
  }

  // Polygon delivery zone takes precedence when present.
  if (Array.isArray(farmer.delivery_zone) && farmer.delivery_zone.length >= 3) {
    const inside = pointInPolygon(buyerPoint, farmer.delivery_zone);
    return inside
      ? { ok: true, reason: 'inside_polygon' }
      : { ok: false, reason: 'Buyer address is outside the farmer delivery zone.' };
  }

  const farmerPoint = parseLatLng(farmer.location);
  const radiusKm = Number(farmer.delivery_radius_km);
  if (!farmerPoint || !Number.isFinite(radiusKm) || radiusKm <= 0) {
    return { ok: false, reason: 'Farmer has not configured a delivery zone.' };
  }

  const distanceKm = haversineKm(farmerPoint, buyerPoint);
  if (distanceKm <= radiusKm) {
    return { ok: true, reason: 'inside_radius', distanceKm };
  }
  return {
    ok: false,
    reason: `Buyer address is ${distanceKm.toFixed(1)} km away, outside the ${radiusKm} km delivery radius.`,
    distanceKm,
  };
}

// POST /api/orders - create an order, validating the delivery zone.
router.post('/', async (req, res) => {
  try {
    const db = req.app && req.app.locals ? req.app.locals.db : null;
    const body = req.body || {};
    const { farmer_id: farmerId, buyer_id: buyerId, items } = body;
    const fulfillment = body.fulfillment || body.delivery_method || 'delivery';

    if (!farmerId) {
      return res.status(400).json({ error: 'farmer_id is required.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required.' });
    }

    const farmer = await getFarmer(db, farmerId);
    const buyerAddress = await getBuyerAddress(db, buyerId, body);
    const zone = validateDeliveryZone(farmer, buyerAddress, fulfillment);

    if (!zone.ok) {
      return res.status(422).json({ error: zone.reason });
    }

    const order = {
      id: orders.length + 1,
      farmer_id: farmerId,
      buyer_id: buyerId,
      items,
      fulfillment,
      status: 'pending',
      created_at: new Date().toISOString(),
    };

    if (db && typeof db.createOrder === 'function') {
      const saved = await db.createOrder(order);
      return res.status(201).json(saved || order);
    }

    orders.push(order);
    return res.status(201).json(order);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create order.' });
  }
});

// GET /api/orders - list orders (kept minimal; no exact farmer address exposed).
router.get('/', async (req, res) => {
  try {
    const db = req.app && req.app.locals ? req.app.locals.db : null;
    if (db && typeof db.listOrders === 'function') {
      const list = await db.listOrders(req.query);
      return res.json(list);
    }
    return res.json(orders);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load orders.' });
  }
});

module.exports = router;
module.exports.validateDeliveryZone = validateDeliveryZone;
module.exports.parseLatLng = parseLatLng;
