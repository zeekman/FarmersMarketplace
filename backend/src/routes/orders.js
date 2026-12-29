const router = require('express').Router();
const logger = require('../logger');
const db = require('../db/schema');
const auth = require('../middleware/auth');
const validate = require('../middleware/validate');
const requireEmailVerified = require('../middleware/requireEmailVerified');
const createPerUserRateLimiter = require('../middleware/rateLimitPerUser');
const { disputeLimit } = require('../middleware/userRateLimits');

const orderRateLimit = createPerUserRateLimiter(
  parseInt(process.env.RATE_LIMIT_ORDER_USER_MAX || '10', 10),
  60 * 1000,
);
const QRCode = require('qrcode');
const {
  sendPayment,
  pathPayment,
  getPathPaymentEstimate,
  getBalance,
  getPlatformFeeInfo,
  createClaimableBalance,
  claimBalance,
  createPreorderClaimableBalance,
  mintRewardTokens,
  invokeEscrowContract,
  parseEscrowError,
  recordCarbonOffset,
  getCarbonOffset,
  generatePaymentLink,
  getMemo,
  isTestnet,
  server: horizonServer,
} = require('../utils/stellar');
const StellarSdk = require('@stellar/stellar-sdk');
const { estimateCarbonFootprint } = require('../utils/carbon');
const {
  validatePayAsset,
  getSlippagePct,
  computeMaxSend,
  createSignedQuote,
  verifySignedQuote,
} = require('../utils/pathPayments');
const {
  sendOrderEmails,
  sendLowStockAlert,
  sendStatusUpdateEmail,
} = require('../utils/mailer');
const { sendPushToUser } = require('../utils/pushNotifications');
const { err } = require('../middleware/error');
const {
  claimIdempotencyKey,
  releaseIdempotencyKey,
  cacheResponse,
  hashRequestBody,
} = require('../utils/idempotency');
const { getTierPrice, reserveCoupon, releaseCoupon } = require('./coupons');
const { checkGeoFence, checkCoordinateGeoFence } = require('../utils/geocheck');
const { broadcastStockUpdate } = require('../utils/stockUpdates');
const { broadcastOrderUpdate } = require('../utils/orderUpdates');
const { couponNowExpression } = require('../utils/couponTime');
const signerService = require('../services/signerService');
const { transition } = require('../models/orderStatus');
const { parsePagination, sendPaginated } = require('../utils/pagination');
const { orderStream } = require('./sseStreams');
const { getRewardSummary, maxRedeemableTokens, redeemRewardTokens, reissueRedeemedTokens } = require('../utils/rewardTokens');
const { getEscrowPaused } = require('../utils/escrowPause');

// XLM per kg per km
const SHIPPING_RATE = 0.001;

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parsePreorderUnlockUnix(preorderDeliveryDate) {
  const ms = Date.parse(`${preorderDeliveryDate}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

function isFlashSaleActive(product) {
  if (!product?.flash_sale_price || !product?.flash_sale_ends_at) return false;
  const now = Date.now();
  const endsAt = new Date(product.flash_sale_ends_at).getTime();
  if (endsAt <= now) return false;
  if (product.flash_sale_starts_at) {
    const startsAt = new Date(product.flash_sale_starts_at).getTime();
    if (startsAt > now) return false;
  }
  return true;
}

async function getEffectiveUnitPrice(product, productId, quantity) {
  if (isFlashSaleActive(product)) return Number(product.flash_sale_price);
  if (product?.price != null) return Number(product.price);
  return getTierPrice(productId, quantity);
}

async function restoreProductStock(productId, quantity) {
  const { rows } = await db.query(
    'UPDATE products SET quantity = quantity + $1 WHERE id = $2 RETURNING quantity',
    [quantity, productId]
  );
  if (rows[0]) broadcastStockUpdate(productId, rows[0].quantity);
}

// #1822: emergency pause circuit breaker for escrow deposits/releases.
// Refund-type exits (claim_timeout_refund, refund) intentionally stay available.
async function rejectIfEscrowPaused(res) {
  let paused = false;
  try {
    paused = await getEscrowPaused();
  } catch (e) {
    logger.warn('[orders] Unable to read escrow paused state', { error: e.message });
    return false;
  }
  if (!paused) return false;
  err(
    res,
    503,
    'Escrow deposits are temporarily paused for maintenance. Please try again later.',
    'escrow_paused'
  );
  return true;
}

// GET /api/orders/fee-preview
router.get('/fee-preview', async (req, res) => {
  const amount = parseFloat(req.query.amount);
  if (!amount || amount <= 0) return res.status(400).json({ error: 'amount is required' });
  const info = await getPlatformFeeInfo(amount);
  // Escrowed orders auto-release to the farmer after this many days (FE-16 shows it at checkout).
  const autoReleaseDays = parseInt(process.env.SOROBAN_ESCROW_TIMEOUT_DAYS || '14', 10);
  res.json({ success: true, total: amount, ...info, auto_release_days: autoReleaseDays });
});

// GET /api/orders/path-estimate — public DEX routing estimate (no auth required)
router.get('/path-estimate', async (req, res) => {
  const { pay_asset, source_asset, source_asset_issuer, amount_xlm } = req.query;

  const destAmount = parseFloat(amount_xlm);
  if (!amount_xlm || Number.isNaN(destAmount) || destAmount <= 0) {
    return err(res, 400, 'amount_xlm must be a positive number', 'validation_error');
  }

  let assetCode;
  let assetIssuer;
  let normalizedPayAsset;
  if (pay_asset !== undefined) {
    let parsed;
    try {
      parsed = validatePayAsset(pay_asset);
    } catch (e) {
      return err(res, 400, e.message, e.code || 'validation_error');
    }
    if (parsed.isNative) {
      return err(res, 400, 'pay_asset must be a non-native asset for path estimates', 'validation_error');
    }
    assetCode = parsed.code;
    assetIssuer = parsed.issuer;
    normalizedPayAsset = parsed.raw;
  } else {
    if (!source_asset || source_asset === 'XLM') {
      return err(res, 400, 'source_asset must be a non-XLM asset code', 'validation_error');
    }
    assetCode = source_asset;
    assetIssuer = source_asset_issuer || undefined;
    normalizedPayAsset = assetIssuer ? `${assetCode}:${assetIssuer}` : assetCode;
  }

  try {
    const estimate = await getPathPaymentEstimate({
      sourceAssetCode: assetCode,
      sourceAssetIssuer: assetIssuer,
      destAmount,
    });
    const slippagePct = getSlippagePct();
    const sendMax = computeMaxSend(estimate.sourceAmount, slippagePct);
    const quote = createSignedQuote({
      payAsset: normalizedPayAsset,
      destAmount,
      sourceAmount: estimate.sourceAmount,
      maxSend: sendMax,
      slippagePct,
      path: estimate.path,
    });
    return res.json({
      success: true,
      quote_id: quote.quoteId,
      pay_asset: normalizedPayAsset,
      source_asset: assetCode,
      source_asset_issuer: assetIssuer || null,
      source_amount: estimate.sourceAmount,
      send_max: sendMax,
      max_send: sendMax,
      dest_asset: 'XLM',
      dest_amount: destAmount,
      path: estimate.path,
      slippage_pct: slippagePct,
      quoted_at: quote.quotedAt,
      expires_at: quote.expiresAt,
      ttl_seconds: quote.ttlSeconds,
    });
  } catch (e) {
    if (e.code === 'no_path') {
      return res.status(422).json({ success: false, code: 'no_payment_path', message: e.message });
    }
    throw e;
  }
});

// Handle bundle orders atomically
async function handleBundleOrder(req, res, bundle_id, address_id, coupon_code, use_soroban_escrow, idempotencyKey) {
  const { rows: bundleRows } = await db.query(
    `SELECT b.*, u.stellar_public_key as farmer_wallet, u.id as farmer_id
     FROM bundles b JOIN users u ON b.farmer_id = u.id
     WHERE b.id = $1`,
    [bundle_id]
  );
  const bundle = bundleRows[0];
  if (!bundle) return err(res, 404, 'Bundle not found', 'not_found');

  if (use_soroban_escrow && (await rejectIfEscrowPaused(res))) return;

  const { rows: bundleItems } = await db.query(
    `SELECT bi.*, p.name as product_name, p.quantity as stock, p.price as product_price,
            p.pricing_type, p.min_weight, p.max_weight, p.unit, p.min_order_quantity,
            p.flash_sale_price, p.flash_sale_starts_at, p.flash_sale_ends_at
     FROM bundle_items bi
     JOIN products p ON bi.product_id = p.id
     WHERE bi.bundle_id = $1`,
    [bundle_id]
  );
  if (bundleItems.length === 0) return err(res, 400, 'Bundle has no products', 'invalid_bundle');

  for (const item of bundleItems) {
    if (item.stock < item.quantity)
      return err(res, 400, `Insufficient stock for "${item.product_name}" in bundle`, 'insufficient_stock');
  }

  const { rows: buyerRows } = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const buyer = buyerRows[0];
  if (!buyer) return err(res, 404, 'Buyer not found', 'not_found');

  const clientIp = req.ip || req.socket?.remoteAddress || '';
  const { allowed: geoAllowed } = await checkGeoFence({ farmer_id: bundle.farmer_id }, buyer, clientIp);
  if (!geoAllowed) return err(res, 403, 'Not available in your region', 'region_restricted');

  let individualTotal = 0;
  for (const item of bundleItems) {
    individualTotal += (isFlashSaleActive(item) ? Number(item.flash_sale_price) : item.product_price) * item.quantity;
  }

  let discount = 0;
  let appliedCoupon = null;
  if (coupon_code) {
    const { rows: cRows } = await db.query(
      `SELECT * FROM coupons WHERE code = $1 AND farmer_id = $2 AND (expires_at IS NULL OR expires_at > ${couponNowExpression(db)}) AND (max_uses IS NULL OR used_count < max_uses)`,
      [coupon_code.trim().toUpperCase(), bundle.farmer_id]
    );
    if (!cRows[0]) return err(res, 400, 'Invalid or expired coupon', 'invalid_coupon');
    appliedCoupon = cRows[0];
    if (appliedCoupon.max_uses_per_user != null) {
      const { rows: useRows } = await db.query(
        'SELECT COUNT(*) as cnt FROM coupon_uses WHERE coupon_id = $1 AND user_id = $2',
        [appliedCoupon.id, req.user.id]
      );
      if (parseInt(useRows[0].cnt, 10) >= appliedCoupon.max_uses_per_user)
        return err(res, 409, 'Coupon already used', 'coupon_already_used');
    }
    discount = appliedCoupon.discount_type === 'percent'
      ? parseFloat((bundle.price * appliedCoupon.discount_value / 100).toFixed(7))
      : Math.min(parseFloat(appliedCoupon.discount_value), bundle.price);
  }

  const totalPrice = parseFloat((bundle.price - discount).toFixed(7));
  if (totalPrice <= 0)
    return err(res, 422, 'Coupon discount must leave a positive order total', 'zero_order_total');

  const balance = await getBalance(buyer.stellar_public_key);
  if (balance < totalPrice + 0.00001) {
    return res.status(402).json({ success: false, message: 'Insufficient XLM balance', code: 'insufficient_balance' });
  }

  let couponUseId = null;
  if (appliedCoupon) {
    couponUseId = await reserveCoupon(appliedCoupon.id, req.user.id);
    if (couponUseId == null)
      return err(res, 409, 'Coupon usage limit reached', 'coupon_exhausted');
  }

  let orderIds = [];
  const runBundleTransaction = async (work) => {
    if (typeof db.withTransaction === 'function') return db.withTransaction(work);

    await db.query('BEGIN');
    try {
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  };

  const executeBundleTransaction = async (tx) => {
    const productIds = bundleItems.map((i) => i.product_id);
    const placeholders = productIds.map((_, i) => `$${i + 1}`).join(',');
    const lockClause = db.isPostgres ? ' FOR UPDATE' : '';
    const { rows: lockedProducts } = await tx.query(
      `SELECT id, name, quantity FROM products WHERE id IN (${placeholders}) ORDER BY id${lockClause}`,
      productIds
    );
    const stockMap = {};
    for (const product of lockedProducts) stockMap[product.id] = product;

    const outOfStock = [];
    for (const item of bundleItems) {
      const stock = stockMap[item.product_id];
      if (!stock || stock.quantity < item.quantity)
        outOfStock.push({ product_id: item.product_id, product_name: item.product_name, available: stock?.quantity ?? 0, required: item.quantity });
    }
    if (outOfStock.length > 0) {
      await db.query('ROLLBACK');
      if (couponUseId != null) await releaseCoupon(appliedCoupon.id, req.user.id, couponUseId);
      return res.status(409).json({ success: false, code: 'insufficient_stock', outOfStock });
    }
    if (outOfStock.length > 0) return { outOfStock, orderIds: [] };

    const createdOrderIds = [];
    for (const item of bundleItems) {
      await tx.query('UPDATE products SET quantity = quantity - $1 WHERE id = $2', [item.quantity, item.product_id]);
    }
    for (const item of bundleItems) {
      const itemPrice = (item.product_price * item.quantity) / individualTotal * bundle.price;
      const { rows: orderRows } = await tx.query(
        `INSERT INTO orders (buyer_id, product_id, quantity, total_price, status, address_id, bundle_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [req.user.id, item.product_id, item.quantity, itemPrice, 'pending', address_id || null, bundle_id]
      );
      const insertedOrderId = orderRows?.[0]?.id ?? Date.now() + Math.floor(Math.random() * 1000);
      orderIds.push(insertedOrderId);
      createdOrderIds.push(orderRows[0].id);
    }
    return { outOfStock: [], orderIds: createdOrderIds };
  };

  try {
    const result = await runBundleTransaction(executeBundleTransaction);
    orderIds = result.orderIds;
    const { outOfStock } = result;
    if (outOfStock.length > 0) {
      return res.status(409).json({ success: false, code: 'insufficient_stock', outOfStock });
    }
  } catch (e) {
    await db.query('ROLLBACK');
    if (couponUseId != null) await releaseCoupon(appliedCoupon.id, req.user.id, couponUseId);
    return err(res, 400, e.message || 'Failed to process bundle order', 'bundle_order_failed');
  }

  let paymentSubmitted = false;
  try {
    const { txHash } = await signerService.signAndSubmit({
      userId: req.user.id,
      purpose: 'bundle_order_payment',
      req,
      buildTx: async ({ secretKey }) => {
        return sendPayment({
          senderSecret: secretKey,
          receiverPublicKey: bundle.farmer_wallet,
          amount: totalPrice,
          memo: `Bundle#${bundle_id}`,
        });
      },
    });
    paymentSubmitted = true;
    for (const orderId of orderIds) {
      await db.query('UPDATE orders SET status = $1, stellar_tx_hash = $2 WHERE id = $3', ['paid', txHash, orderId]);
      broadcastOrderUpdate(req.user.id, orderId, 'paid');
    }
    const savings = parseFloat((individualTotal - totalPrice).toFixed(7));
    const responseData = {
      success: true,
      orderIds,
      bundleId: bundle_id,
      status: 'paid',
      txHash,
      totalPrice,
      bundlePrice: bundle.price,
      individualTotal,
      savings: savings > 0 ? savings : undefined,
      discount: discount > 0 ? discount : undefined,
      coupon: appliedCoupon ? { code: appliedCoupon.code, discount_type: appliedCoupon.discount_type } : undefined,
    };
    if (idempotencyKey) await cacheResponse(idempotencyKey, { ...responseData, _status: 200 }, undefined, req.user.id);

    // Send bundle receipt email (non-fatal)
    const { sendBundleReceiptEmail } = require('../utils/mailer');
    sendBundleReceiptEmail({ buyer, bundle, items: bundleItems, totalPrice, discount, txHash })
      .catch(() => {});

    return res.json(responseData);
  } catch (e) {
    if (couponUseId != null && !paymentSubmitted)
      await releaseCoupon(appliedCoupon.id, req.user.id, couponUseId);
    await db.query('BEGIN');
    for (const orderId of orderIds) {
      await db.query('UPDATE orders SET status = $1 WHERE id = $2', ['failed', orderId]);
    }
    for (const item of bundleItems) {
      await db.query('UPDATE products SET quantity = quantity + $1 WHERE id = $2', [item.quantity, item.product_id]);
    }
    await db.query('COMMIT');
    await runBundleTransaction(async (tx) => {
      for (const orderId of orderIds) {
        await tx.query('UPDATE orders SET status = $1 WHERE id = $2', ['failed', orderId]);
      }
      for (const item of bundleItems) {
        await tx.query('UPDATE products SET quantity = quantity + $1 WHERE id = $2', [item.quantity, item.product_id]);
      }
    });
    for (const orderId of orderIds) broadcastOrderUpdate(req.user.id, orderId, 'failed');
    const errorData = { success: false, message: 'Payment failed: ' + e.message, code: 'payment_failed', orderIds };
    if (idempotencyKey) await cacheResponse(idempotencyKey, { ...errorData, _status: 402 }, undefined, req.user.id);
    return res.status(402).json(errorData);
  }
}

/**
 * @swagger
 * /api/orders:
 *   post:
 *     summary: Place and pay for an order (buyer only)
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

router.post('/', auth, requireEmailVerified, orderRateLimit, validate.order, async (req, res) => {
  if (req.user.role !== 'buyer') return err(res, 403, 'Only buyers can place orders', 'forbidden');

  const {
    product_id,
    quantity,
    address_id,
    coupon_code,
    use_soroban_escrow,
    custom_price,
    weight,
    source_asset,
    bundle_id,
    source_asset_code,
    source_asset_issuer,
    max_source_amount,
    pay_asset,
    quote_id,
    quote_expires_at,
  } = req.body;

  // Resolve path-payment asset: prefer `pay_asset` (`native` or `CODE:ISSUER`, allow-list validated),
  // falling back to legacy `source_asset_code`/`source_asset` fields for backward compatibility.
  let _sourceAssetCode = source_asset_code || (source_asset && source_asset.code);
  let _sourceAssetIssuer = source_asset_issuer || (source_asset && source_asset.issuer);
  let normalizedPayAsset = 'native';
  if (pay_asset !== undefined) {
    let parsedPayAsset;
    try {
      parsedPayAsset = validatePayAsset(pay_asset);
    } catch (e) {
      return err(res, 400, e.message, e.code || 'validation_error');
    }
    normalizedPayAsset = parsedPayAsset.raw;
    if (parsedPayAsset.isNative) {
      _sourceAssetCode = null;
      _sourceAssetIssuer = null;
    } else {
      _sourceAssetCode = parsedPayAsset.code;
      _sourceAssetIssuer = parsedPayAsset.issuer;
    }
  } else if (_sourceAssetCode && _sourceAssetCode !== 'XLM') {
    normalizedPayAsset = _sourceAssetIssuer ? `${_sourceAssetCode}:${_sourceAssetIssuer}` : _sourceAssetCode;
  }
  const idempotencyKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];

  if (!idempotencyKey || !UUID_V4_RE.test(idempotencyKey)) {
    return err(res, 400, 'X-Idempotency-Key header must be a valid UUID v4', 'invalid_idempotency_key');
  }

  const requestHash = hashRequestBody(req.body);

  try {
    const claim = await claimIdempotencyKey(req.user.id, idempotencyKey, undefined, requestHash);
    if (claim.status === 'reused') {
      return err(res, 422, 'Idempotency-Key was already used with a different request body', 'idempotency_key_reused');
    }
    if (claim.status === 'cached') {
      const cached = claim.response;
      res.set('Idempotent-Replayed', 'true');
      return res.status(cached._status || (cached.success ? 201 : 402)).json(cached);
    }
    if (claim.status === 'in_progress') {
      return err(res, 409, 'An order with this idempotency key is still processing', 'request_in_progress');
    }
    res.once('finish', () => {
      releaseIdempotencyKey(idempotencyKey, req.user.id).catch((error) => {
        logger.error('[orders] Failed to release pending idempotency key', { error: error.message });
      });
    });
  } catch (e) {
    logger.error('[orders] idempotency cache error', { error: e.message });
    return res.status(503).json({ success: false, error: 'Service temporarily unavailable', code: 'idempotency_unavailable' });
  }

  if (address_id) {
    const { rows: addrRows } = await db.query('SELECT * FROM addresses WHERE id = $1 AND user_id = $2', [address_id, req.user.id]);
    if (!addrRows[0]) return err(res, 400, 'Invalid address_id', 'validation_error');
  }

  if (bundle_id) {
    return await handleBundleOrder(req, res, bundle_id, address_id, coupon_code, use_soroban_escrow, idempotencyKey);
  }

  if (use_soroban_escrow && (await rejectIfEscrowPaused(res))) return;

  const { rows: prodRows } = await db.query(
    `SELECT p.*, u.stellar_public_key as farmer_wallet, u.id as farmer_id
     FROM products p JOIN users u ON p.farmer_id = u.id WHERE p.id = $1`,
    [product_id]
  );
  const product = prodRows[0];
  if (!product) return err(res, 404, 'Product not found', 'not_found');
  if (String(product.farmer_id) === String(req.user.id))
    return err(res, 403, 'You cannot order your own product', 'self_purchase_not_allowed');
  if (product.active === false || product.active === 0)
    return err(res, 404, 'Product is not active', 'product_unavailable');

  const now = Date.now();
  if (product.best_before && String(product.best_before).slice(0, 10) < new Date(now).toISOString().slice(0, 10))
    return err(res, 410, 'Product has expired', 'product_expired');
  if (product.available_from) {
    const availableFrom = new Date(product.available_from).getTime();
    if (Number.isNaN(availableFrom))
      return err(res, 409, 'Product availability schedule is invalid', 'invalid_product_schedule');
    if (availableFrom > now)
      return err(res, 422, 'Product is not available yet', 'product_not_yet_available');
  }
  if (product.available_until) {
    const availableUntil = new Date(product.available_until).getTime();
    if (Number.isNaN(availableUntil))
      return err(res, 409, 'Product availability schedule is invalid', 'invalid_product_schedule');
    if (availableUntil < now)
      return err(res, 410, 'Product availability period has ended', 'product_unavailable');
  }
  if (Number(product.quantity) < quantity)
    return err(res, 409, 'Insufficient stock for this product', 'out_of_stock');

  // Flash sale timing — server time is the source of truth
  if (product.flash_sale_price && product.flash_sale_ends_at) {
    const now = Date.now();
    if (product.flash_sale_starts_at && new Date(product.flash_sale_starts_at).getTime() > now)
      return err(res, 422, 'Flash sale has not started yet', 'flash_sale_not_started');
    if (new Date(product.flash_sale_ends_at).getTime() <= now)
      return err(res, 422, 'Flash sale has ended', 'flash_sale_ended');
  }

  const { rows: buyerRows } = await db.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const buyer = buyerRows[0];

  const clientIp = req.ip || req.socket?.remoteAddress || '';
  const skipGeofence = req.user.role === 'admin' && req.body.skip_geofence === true;

  if (!skipGeofence) {
    // Country-code geo-fence check
    const { allowed: geoAllowed } = await checkGeoFence(product, buyer, clientIp);
    if (!geoAllowed) return err(res, 403, 'Not available in your region', 'region_restricted');

    // Block order if product has allowed_regions but buyer provides no coordinates
    const { delivery_lat, delivery_lng } = req.body;
    let allowedRegions = [];
    try { allowedRegions = product.allowed_regions ? JSON.parse(product.allowed_regions) : []; } catch { allowedRegions = []; }
    if (Array.isArray(allowedRegions) && allowedRegions.length > 0 && delivery_lat == null && delivery_lng == null) {
      return err(res, 403, 'Location coordinates are required to order this product. Please enable location services.', 'geofence_required');
    }

    // Coordinate-based geo-fence check
    const coordFence = checkCoordinateGeoFence(product, delivery_lat, delivery_lng);
    if (!coordFence.allowed)
      return err(res, 403, 'Delivery location is outside the permitted area for this product', coordFence.reason || 'outside_delivery_area');
  }

  const parsedWeight = weight != null ? parseFloat(weight) : null;
  if (product.pricing_type === 'weight') {
    if (!parsedWeight || isNaN(parsedWeight) || parsedWeight <= 0)
      return err(res, 400, 'weight is required for weight-based products', 'validation_error');
    if (parsedWeight < product.min_weight)
      return err(res, 400, `weight must be at least ${product.min_weight} ${product.unit}`, 'validation_error');
    if (parsedWeight > product.max_weight)
      return err(res, 400, `weight cannot exceed ${product.max_weight} ${product.unit}`, 'validation_error');
  }

  const moq = product.min_order_quantity || 1;
  if (quantity < moq) return err(res, 400, `Minimum order is ${moq} units`, 'below_moq');

  // Determine unit price based on pricing model
  let unitPrice;
  if (product.pricing_model === 'pwyw') {
    if (custom_price == null || custom_price < product.min_price)
      return err(res, 422, `Offered price is below the minimum of ${product.min_price} XLM`, 'below_min_price');
    unitPrice = parseFloat(custom_price);
  } else if (product.pricing_model === 'donation') {
    if (!custom_price || custom_price <= 0)
      return err(res, 400, 'Donation amount must be positive', 'validation_error');
    unitPrice = parseFloat(custom_price);
  } else {
    unitPrice = await getEffectiveUnitPrice(product, product_id, quantity);
  }

  const subtotal = product.pricing_type === 'weight'
    ? unitPrice * parsedWeight
    : unitPrice * quantity;

  // Coupon discount
  let discount = 0;
  let appliedCoupon = null;
  if (coupon_code) {
    const { rows: cRows } = await db.query(
      `SELECT * FROM coupons WHERE code = $1 AND farmer_id = $2 AND (expires_at IS NULL OR expires_at > ${couponNowExpression(db)}) AND (max_uses IS NULL OR used_count < max_uses)`,
      [coupon_code.trim().toUpperCase(), product.farmer_id]
    );
    if (!cRows[0]) return err(res, 400, 'Invalid or expired coupon', 'invalid_coupon');
    appliedCoupon = cRows[0];
    if (appliedCoupon.max_uses_per_user != null) {
      const { rows: useRows } = await db.query(
        'SELECT COUNT(*) as cnt FROM coupon_uses WHERE coupon_id = $1 AND user_id = $2',
        [appliedCoupon.id, req.user.id]
      );
      if (parseInt(useRows[0].cnt, 10) >= appliedCoupon.max_uses_per_user)
        return err(res, 409, 'Coupon already used', 'coupon_already_used');
    }
    discount = appliedCoupon.discount_type === 'percent'
      ? parseFloat((subtotal * appliedCoupon.discount_value / 100).toFixed(7))
      : Math.min(parseFloat(appliedCoupon.discount_value), subtotal);
  }

  // Bundle discount (multi-product from same farmer)
  let bundleDiscount = 0;
  let appliedBundleDiscount = null;
  try {
    const { rows: pendingItems } = await db.query(
      `SELECT COUNT(DISTINCT product_id) as cnt FROM orders
       WHERE buyer_id = $1
         AND status IN ('paid', 'processing', 'shipped', 'delivered')
         AND product_id <> $3
         AND product_id IN (SELECT id FROM products WHERE farmer_id = $2)`,
      [req.user.id, product.farmer_id, product_id]
    );
    const distinctProducts = parseInt(pendingItems[0]?.cnt || 0, 10) + 1;
    if (distinctProducts >= 2) {
      const { rows: tiers } = await db.query(
        `SELECT * FROM bundle_discounts WHERE farmer_id = $1 AND min_products <= $2
         ORDER BY min_products DESC LIMIT 1`,
        [product.farmer_id, distinctProducts]
      );
      if (tiers[0]) {
        appliedBundleDiscount = tiers[0];
        bundleDiscount = parseFloat(((subtotal - discount) * tiers[0].discount_percent / 100).toFixed(7));
      }
    }
  } catch (error) {
    logger.warn('[orders] Bundle discount lookup failed', { error: error.message });
  }

  const preRewardTotal = parseFloat((subtotal - discount - bundleDiscount).toFixed(7));

  // Reward tokens (#1504): capped by vested balance and max_redemption_bps × order total.
  let rewardTokens = 0;
  let rewardDiscount = 0;
  let rewardRedeemTxHash = null;
  const requestedRewardTokens = parseInt(req.body.reward_tokens, 10) || 0;
  if (requestedRewardTokens > 0) {
    if (req.body.payment_method === 'sep7' || (_sourceAssetCode && _sourceAssetCode !== 'XLM')) {
      return err(res, 422, 'Reward tokens can only be redeemed on direct XLM payments', 'reward_redemption_unsupported');
    }
    let summary;
    try {
      summary = await getRewardSummary(buyer.stellar_public_key);
    } catch (e) {
      return err(res, 502, 'Unable to read reward token balance: ' + e.message, 'reward_lookup_failed');
    }
    if (!summary.configured) return err(res, 422, 'Reward tokens are not enabled', 'rewards_disabled');
    const maxTokens = maxRedeemableTokens({
      vested: summary.vested,
      maxRedemptionBps: summary.maxRedemptionBps,
      orderTotal: preRewardTotal,
      xlmPerToken: summary.xlmPerToken,
    });
    if (requestedRewardTokens > maxTokens) {
      return err(res, 422, `You can redeem at most ${maxTokens} reward tokens on this order`, 'reward_redemption_exceeds_limit');
    }
    rewardTokens = requestedRewardTokens;
    rewardDiscount = parseFloat((rewardTokens * summary.xlmPerToken).toFixed(7));
  }

  const totalPrice = parseFloat((preRewardTotal - rewardDiscount).toFixed(7));
  if (totalPrice <= 0)
    return err(res, 422, 'Coupon discount must leave a positive order total', 'zero_order_total');

  const usePathPayment = !!(_sourceAssetCode && _sourceAssetCode !== 'XLM');

  // Path payment pre-flight — verify the DEX path and compute sendMax BEFORE creating the
  // order so that the order is never persisted when no valid path exists.
  let pathSendMax = null;
  let pathHops = [];
  let pathEstimatedSourceAmount = null;
  let verifiedQuote = null;
  if (usePathPayment) {
    // Enforce 30s price quote expiration when client submits a quote_id or quote_expires_at.
    if (quote_id) {
      try {
        verifiedQuote = verifySignedQuote(quote_id, {
          expectedPayAsset: normalizedPayAsset,
          expectedDestAmount: totalPrice,
        });
      } catch (qErr) {
        if (qErr.code === 'quote_expired' || qErr.code === 'quote_mismatch') {
          return res.status(422).json({ success: false, code: qErr.code, message: qErr.message });
        }
        return err(res, 400, qErr.message, qErr.code || 'invalid_quote');
      }
    } else if (quote_expires_at) {
      const expMs = Date.parse(quote_expires_at);
      if (Number.isNaN(expMs)) {
        return err(res, 400, 'quote_expires_at must be a valid ISO timestamp', 'invalid_quote');
      }
      if (Date.now() > expMs) {
        return res.status(422).json({
          success: false,
          code: 'quote_expired',
          message: 'Price quote has expired; please request a new quote',
        });
      }
    }

    const slippagePct = getSlippagePct();
    let estimate;
    try {
      estimate = await getPathPaymentEstimate({
        sourceAssetCode: _sourceAssetCode,
        sourceAssetIssuer: _sourceAssetIssuer,
        destAmount: totalPrice,
      });
    } catch (pathErr) {
      return res.status(422).json({
        success: false,
        code: 'no_payment_path',
        message: pathErr.message || 'No payment path found',
      });
    }
    pathHops = estimate.path || [];
    pathEstimatedSourceAmount = estimate.sourceAmount;
    const slippageAdjusted = computeMaxSend(estimate.sourceAmount, slippagePct);
    if (max_source_amount != null && parseFloat(max_source_amount) < estimate.sourceAmount) {
      return res.status(422).json({ success: false, code: 'no_payment_path', message: 'max_source_amount is below the current path rate' });
    }
    if (verifiedQuote && estimate.sourceAmount > verifiedQuote.max_send) {
      return res.status(422).json({
        success: false,
        code: 'slippage_exceeded',
        message: 'Live DEX rate exceeded quoted max_send; please request a new quote',
      });
    }
    if (max_source_amount != null) {
      pathSendMax = parseFloat(parseFloat(max_source_amount).toFixed(7));
    } else if (verifiedQuote) {
      pathSendMax = verifiedQuote.max_send;
    } else {
      pathSendMax = slippageAdjusted;
    }
  } else {
    // Standard XLM balance check (skipped for path payments)
    const balance = await getBalance(buyer.stellar_public_key);
    if (balance < totalPrice + 0.00001)
      return res.status(402).json({ success: false, message: 'Insufficient XLM balance', code: 'insufficient_balance' });
  }

  // BE-37: Capture fiat rate snapshot at order creation
  let fiatCurrency = null;
  let fiatRate = null;
  let fiatTotal = null;
  try {
    const { rows: rateRows } = await db.query(
      'SELECT rate, fetchedAt FROM exchange_rates WHERE currency = $1 ORDER BY fetchedAt DESC LIMIT 1',
      ['USD']
    );
    if (rateRows[0] && (Date.now() - new Date(rateRows[0].fetchedAt).getTime() <= 5 * 60 * 1000)) {
      fiatCurrency = 'USD';
      fiatRate = parseFloat(rateRows[0].rate);
      fiatTotal = parseFloat((totalPrice * fiatRate).toFixed(2));
    }
  } catch (rateErr) {
    // Non-fatal: order proceeds even if fiat snapshot fails
    logger.warn('[orders] Failed to capture fiat rate snapshot', { error: rateErr.message });
  }

  let orderRows;
  try {
    ({ orderRows, reservedQuantity } = await db.withTransaction(async (tx) => {
      const { rows: reservedRows } = await tx.query(
        `UPDATE products
         SET quantity = quantity - $1
         WHERE id = $2
           AND quantity >= $1
           AND active = true
           AND (available_from IS NULL OR available_from <= CURRENT_TIMESTAMP)
           AND (available_until IS NULL OR available_until >= CURRENT_TIMESTAMP)
           AND (best_before IS NULL OR best_before >= CURRENT_DATE)
         RETURNING quantity`,
        [quantity, product_id]
      );
      if (!reservedRows[0]) {
        const stockError = new Error('Insufficient stock or product no longer available');
        stockError.status = 409;
        stockError.code = 'insufficient_stock';
        stockError.publicMessage = stockError.message;
        throw stockError;
      }
      const { rows } = await tx.query(
        `INSERT INTO orders (buyer_id, product_id, quantity, total_price, custom_price, status, address_id, fiat_currency, fiat_rate, fiat_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [req.user.id, product_id, quantity, totalPrice, custom_price || null, 'pending', address_id || null, fiatCurrency, fiatRate, fiatTotal]
      );
      return { orderRows: rows, reservedQuantity: reservedRows[0].quantity };
    }));
    ({ rows: orderRows } = await db.query(
      `INSERT INTO orders (buyer_id, product_id, quantity, total_price, custom_price, status, address_id, fiat_currency, fiat_rate, fiat_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [req.user.id, product_id, quantity, totalPrice, custom_price || null, 'pending', address_id || null, fiatCurrency, fiatRate, fiatTotal]
    ));
  } catch (error) {
    await restoreProductStock(product_id, quantity).catch(() => {});
    logger.error('[orders] Failed to create order after stock reservation', { error: error.message });
    return err(res, 500, 'Unable to create order', 'order_creation_failed');
  }
  const orderId = orderRows[0].id;
  let couponUseId = null;
  if (appliedCoupon && req.body.payment_method !== 'sep7') {
    couponUseId = await reserveCoupon(appliedCoupon.id, req.user.id);
    if (couponUseId == null) {
      await transition(orderId, 'pending', 'failed', { actor: 'checkout', reason: 'coupon_exhausted' });
      await restoreProductStock(product_id, quantity);
      return err(res, 409, 'Coupon usage limit reached', 'coupon_exhausted');
    }
  }

  // SEP-0007 wallet flow — return payment link without processing
  if (req.body.payment_method === 'sep7') {
    const memo = `order:${orderId}`;
    try {
      await db.query('UPDATE orders SET stellar_memo = $1 WHERE id = $2', [memo, orderId]);
    } catch (error) {
      await transition(orderId, 'pending', 'failed', { actor: 'checkout', reason: 'payment_link_creation_failed' });
      try {
        await restoreProductStock(product_id, quantity);
      } catch (restoreError) {
        logger.error('[orders] Failed to restore stock after SEP-0007 setup failure', {
          productId: product_id,
          error: restoreError.message,
        });
      }
      logger.error('[orders] Failed to persist SEP-0007 payment memo', { error: error.message });
      return err(res, 500, 'Unable to create payment link', 'payment_link_creation_failed');
    }
    if (appliedCoupon) {
      await db.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = $1', [appliedCoupon.id]);
      await db.query('INSERT INTO coupon_uses (coupon_id, user_id) VALUES ($1, $2)', [appliedCoupon.id, req.user.id]);
    }
    const paymentLink = generatePaymentLink({
      destination: product.farmer_wallet,
      amount: String(totalPrice),
      assetCode: 'XLM',
      assetIssuer: '',
      memo,
    });
    const responseData = {
      success: true,
      orderId,
      status: 'pending',
      totalPrice,
      paymentLink,
      message: 'Order created for SEP-0007 payment',
    };
    if (idempotencyKey) await cacheResponse(idempotencyKey, { ...responseData, _status: 200 }, undefined, req.user.id);
    return res.status(200).json(responseData);
  }

  // Reward token redemption (#1504) — burn before paying so the discount is never given for free.
  if (rewardTokens > 0) {
    try {
      const { txHash: rewardHash } = await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'reward_token_redemption',
        req,
        buildTx: async ({ secretKey }) => {
          return redeemRewardTokens({
            buyerSecret: secretKey,
            buyerPublicKey: buyer.stellar_public_key,
            orderId,
            amount: rewardTokens,
          });
        },
      });
      rewardRedeemTxHash = rewardHash;
      await db.query(
        'UPDATE orders SET reward_tokens_redeemed = $1, reward_discount = $2, reward_redeem_tx_hash = $3 WHERE id = $4',
        [rewardTokens, rewardDiscount, rewardRedeemTxHash, orderId]
      );
    } catch (e) {
      logger.warn('[Rewards] Redemption failed', { orderId, error: e.message });
      if (couponUseId != null) await releaseCoupon(appliedCoupon.id, req.user.id, couponUseId);
      await transition(orderId, 'pending', 'failed', { actor: 'checkout', reason: 'reward_redemption_failed' });
      await restoreProductStock(product_id, quantity);
      return err(res, 402, 'Reward token redemption failed: ' + e.message, 'reward_redemption_failed');
    }
  }

  // Payment processing
  let paymentSubmitted = false;
  let conversionTxHash = null;
  try {
    let txHash;
    let balanceId = null;

    if (use_soroban_escrow) {
      // Convert-then-Escrow (see docs/PATH_PAYMENTS.md): when paying with a non-native
      // asset into Soroban escrow, atomically convert the buyer's pay_asset to exact
      // totalPrice XLM via self-addressed pathPaymentStrictReceive before depositing XLM.
      if (usePathPayment) {
        const convResult = await signerService.signAndSubmit({
          userId: req.user.id,
          purpose: 'escrow_path_conversion',
          req,
          buildTx: async ({ secretKey }) => {
            return pathPayment({
              senderSecret: secretKey,
              sourceAssetCode: _sourceAssetCode,
              sourceAssetIssuer: _sourceAssetIssuer,
              sendMax: pathSendMax,
              receiverPublicKey: buyer.stellar_public_key,
              destAmount: totalPrice,
              path: pathHops,
              memo: `Order#${orderId}`,
            });
          },
        });
        conversionTxHash = convResult.txHash;
      }

      const timeoutDays = parseInt(process.env.SOROBAN_ESCROW_TIMEOUT_DAYS || '14', 10);
      const timeoutUnix = Math.floor(Date.now() / 1000) + timeoutDays * 24 * 60 * 60;

      // #860: Look up cooperative membership and royalty rate for the farmer.
      let cooperativeAddress = null;
      let cooperativeRoyaltyBps = 0;
      try {
        const { rows: coopRows } = await db.query(
          `SELECT c.stellar_public_key, c.royalty_bps
           FROM cooperatives c
           JOIN cooperative_members cm ON cm.cooperative_id = c.id
           WHERE cm.user_id = $1
           ORDER BY c.created_at DESC
           LIMIT 1`,
          [product.farmer_id]
        );
        if (coopRows[0] && coopRows[0].stellar_public_key) {
          cooperativeAddress = coopRows[0].stellar_public_key;
          cooperativeRoyaltyBps = coopRows[0].royalty_bps || 0;
        }
      } catch (coopErr) {
        logger.warn('[orders] cooperative lookup failed (non-fatal):', { error: coopErr.message });
      }

      const result = await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'escrow_deposit',
        req,
        buildTx: async ({ secretKey }) => {
          return invokeEscrowContract({
            action: 'deposit',
            senderSecret: secretKey,
            orderId,
            buyerPublicKey: buyer.stellar_public_key,
            farmerPublicKey: product.farmer_wallet,
            amount: totalPrice,
            timeoutUnix,
            userId: req.user.id,
            cooperativeAddress,
            cooperativeRoyaltyBps,
            releaseAfterUnix: product.is_preorder && product.preorder_delivery_date
              ? parsePreorderUnlockUnix(product.preorder_delivery_date) || 0
              : 0,
          });
        },
      });
      txHash = result.txHash;
      paymentSubmitted = true;
      balanceId = `soroban:${orderId}`;
      await db.query(
        'UPDATE orders SET status = $1, stellar_tx_hash = $2, escrow_balance_id = $3, escrow_status = $4, timeout_unix = $5 WHERE id = $6',
        ['paid', txHash, balanceId, 'funded', timeoutUnix, orderId]
      );
    } else if (product.is_preorder && product.preorder_delivery_date) {
      const unlockAtUnix = parsePreorderUnlockUnix(product.preorder_delivery_date);
      if (!unlockAtUnix) throw new Error('Invalid pre-order delivery date on product');
      const hold = await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'preorder_claimable_balance',
        req,
        buildTx: async ({ secretKey }) => {
          return createPreorderClaimableBalance({
            senderSecret: secretKey,
            farmerPublicKey: product.farmer_wallet,
            amount: totalPrice,
            unlockAtUnix,
          });
        },
      });
      txHash = hold.txHash;
      paymentSubmitted = true;
      balanceId = hold.balanceId;
      await db.query(
        'UPDATE orders SET status = $1, stellar_tx_hash = $2, escrow_balance_id = $3, escrow_status = $4 WHERE id = $5',
        ['paid', txHash, balanceId, 'funded', orderId]
      );
    } else if (usePathPayment) {
      const result = await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'order_path_payment',
        req,
        buildTx: async ({ secretKey }) => {
          return pathPayment({
            senderSecret: secretKey,
            sourceAssetCode: _sourceAssetCode,
            sourceAssetIssuer: _sourceAssetIssuer,
            sendMax: pathSendMax,
            receiverPublicKey: product.farmer_wallet,
            destAmount: totalPrice,
            path: pathHops,
            memo: `Order#${orderId}`,
          });
        },
      });
      txHash = result.txHash;
      paymentSubmitted = true;
      await db.query('UPDATE orders SET status = $1, stellar_tx_hash = $2 WHERE id = $3', ['paid', txHash, orderId]);
    } else {
      const result = await signerService.signAndSubmit({
        userId: req.user.id,
        purpose: 'order_payment',
        req,
        buildTx: async ({ secretKey }) => {
          return sendPayment({
            senderSecret: secretKey,
            receiverPublicKey: product.farmer_wallet,
            amount: totalPrice,
            memo: `Order#${orderId}`,
          });
        },
      });
      txHash = result.txHash;
      paymentSubmitted = true;
      await db.query('UPDATE orders SET status = $1, stellar_tx_hash = $2 WHERE id = $3', ['paid', txHash, orderId]);
    }
    broadcastOrderUpdate(req.user.id, orderId, 'paid');

    const { rows: farmerRows } = await db.query(
      'SELECT id, name, email, stellar_public_key FROM users WHERE id = $1',
      [product.farmer_id]
    );
    const farmer = farmerRows[0];

    // One-time referral bonus
    if (buyer.referred_by && buyer.referral_bonus_sent === 0) {
      const { rows: refPeek } = await db.query('SELECT stellar_public_key FROM users WHERE id = $1', [buyer.referred_by]);
      const treasurySecret = process.env.MARKETPLACE_TREASURY_SECRET;
      if (refPeek[0] && treasurySecret) {
        try {
          await sendPayment({ senderSecret: treasurySecret, receiverPublicKey: refPeek[0].stellar_public_key, amount: 1.0, memo: `Referral Bonus: ${buyer.name}`.slice(0, 28) });
          await db.query('UPDATE users SET referral_bonus_sent = 1 WHERE id = $1', [buyer.id]);
        } catch (bonusErr) {
          logger.error('[Referral] Failed to send bonus:', { error: bonusErr.message });
        }
      }
    }

    Promise.resolve(
      sendOrderEmails({ order: { id: orderId, quantity, total_price: totalPrice, stellar_tx_hash: txHash }, product, buyer, farmer })
    ).catch((mailErr) => logger.error('Email notification failed:', { error: mailErr.message }));

    if (farmer) {
      Promise.resolve(
        sendPushToUser(farmer.id, { title: 'New order received', body: `${buyer.name} ordered ${quantity} ${product.unit || 'unit'} of ${product.name}`, url: '/dashboard' })
      ).catch((pushErr) => logger.error('Push notification failed:', { error: pushErr.message }));
    }

    const { rows: updRows } = await db.query(
      'SELECT quantity, low_stock_threshold, low_stock_alerted FROM products WHERE id = $1',
      [product_id]
    );
    const updated = updRows[0];
    if (updated && updated.low_stock_threshold > 0 && updated.quantity <= updated.low_stock_threshold && !updated.low_stock_alerted) {
      await db.query('UPDATE products SET low_stock_alerted = 1 WHERE id = $1', [product_id]);
      Promise.resolve(sendLowStockAlert({ product: { ...product, quantity: updated.quantity }, farmer }))
        .catch((e) => logger.error('Low-stock alert failed:', { error: e.message }));
    }
    const rewardAmount = Math.floor(totalPrice);
    if (rewardAmount > 0 && buyer.stellar_public_key) {
      try {
        Promise.resolve(mintRewardTokens(buyer.stellar_public_key, rewardAmount))
          .then((mintHash) => mintHash && db.query('UPDATE orders SET reward_mint_tx_hash = $1 WHERE id = $2', [mintHash, orderId]))
          .catch((e) => logger.warn('[Rewards] Mint failed (non-fatal):', { error: e.message }));
      } catch (e) {
        logger.warn('[Rewards] Mint failed (non-fatal):', { error: e.message });
      }
    }

    const feeInfo = await getPlatformFeeInfo(totalPrice);
    const responseData = {
      success: true,
      orderId,
      status: 'paid',
      txHash,
      totalPrice,
      quantity,
      sorobanEscrow: !!use_soroban_escrow,
      discount: discount > 0 ? discount : undefined,
      bundleDiscount: bundleDiscount > 0 ? { amount: bundleDiscount, percent: appliedBundleDiscount.discount_percent, minProducts: appliedBundleDiscount.min_products } : undefined,
      fee: feeInfo.feeAmount > 0 ? { percent: feeInfo.feePercent, amount: feeInfo.feeAmount, farmerAmount: feeInfo.farmerAmount } : undefined,
      preorder: !!product.is_preorder,
      preorderDeliveryDate: product.preorder_delivery_date || null,
      claimableBalanceId: balanceId,
      sourceAsset: usePathPayment ? _sourceAssetCode : 'XLM',
      payAsset: normalizedPayAsset,
      maxSend: usePathPayment ? pathSendMax : undefined,
      estimatedSourceAmount: usePathPayment ? pathEstimatedSourceAmount : undefined,
      conversionTxHash: conversionTxHash || undefined,
      rewardRedemption: rewardTokens > 0 ? { tokens: rewardTokens, discount: rewardDiscount, txHash: rewardRedeemTxHash } : undefined,
    };
    if (idempotencyKey) await cacheResponse(idempotencyKey, { ...responseData, _status: 201 }, undefined, req.user.id);
    return res.status(201).json(responseData);
  } catch (e) {
    if (couponUseId != null && !paymentSubmitted)
      await releaseCoupon(appliedCoupon.id, req.user.id, couponUseId);
    if (usePathPayment) {
      // Path payment orders must not be persisted on failure — delete the pending row
      await db.query('DELETE FROM orders WHERE id = $1', [orderId]);
      await restoreProductStock(product_id, quantity);
      return res.status(422).json({ success: false, code: 'no_payment_path', message: e.message || 'Path payment could not be completed' });
    }
    if (rewardRedeemTxHash) {
      reissueRedeemedTokens({ buyerPublicKey: buyer.stellar_public_key, orderId, amount: rewardTokens })
        .catch((re) => logger.error('[Rewards] Reissue after failed payment failed', { orderId, error: re.message }));
    }
    await transition(orderId, 'pending', 'failed', { actor: 'checkout', reason: e.code || 'payment_failed' });
    await restoreProductStock(product_id, quantity);

    if (e.code === 'account_not_found') {
      return res.status(402).json({ success: false, message: 'Please fund your wallet before purchasing', code: 'unfunded_account', orderId });
    }

    const errorData = { success: false, message: 'Payment failed: ' + e.message, code: 'payment_failed', orderId };
    if (idempotencyKey) await cacheResponse(idempotencyKey, { ...errorData, _status: 402 }, undefined, req.user.id);
    return res.status(402).json(errorData);
  }
});

// GET /api/orders
router.get('/', auth, async (req, res) => {
  const { status } = req.query;
  const { page, limit, offset } = parsePagination(req);

  const conditions = ['o.buyer_id = $1'];
  const params = [req.user.id];
  if (status) { conditions.push(`o.status = $${params.length + 1}`); params.push(status); }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const { rows: countRows } = await db.query(`SELECT COUNT(*) as count FROM orders o ${where}`, params);
  const total = parseInt(countRows[0].count, 10);

  const { rows: data } = await db.query(
    `SELECT o.*, p.name as product_name, p.unit, p.is_preorder, p.preorder_delivery_date, p.farmer_id, u.name as farmer_name,
            hb.batch_code as harvest_batch_code, hb.harvest_date as harvest_batch_date, hb.notes as harvest_batch_notes,
            a.label as address_label, a.street as address_street, a.city as address_city,
            a.country as address_country, a.postal_code as address_postal_code,
            rr.status as return_status, rr.reason as return_reason, rr.reject_reason, rr.refund_tx_hash,
            (SELECT h.reason FROM order_status_history h
              WHERE h.order_id = o.id AND h.to_status = 'failed'
              ORDER BY h.created_at DESC, h.id DESC LIMIT 1) as failure_reason,
            (SELECT d.id FROM disputes d WHERE d.order_id = o.id) as dispute_id
     FROM orders o
     JOIN products p ON o.product_id = p.id
     JOIN users u ON p.farmer_id = u.id
     LEFT JOIN harvest_batches hb ON hb.id = p.batch_id
     LEFT JOIN addresses a ON o.address_id = a.id
     LEFT JOIN return_requests rr ON rr.order_id = o.id
     ${where}
     ORDER BY o.created_at DESC, o.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );

  await Promise.all(data.map(async (o) => {
    if (o.status !== 'paid' || !o.stellar_tx_hash || o.stellar_memo) return;
    const memo = await getMemo(o.stellar_tx_hash);
    if (memo) {
      o.stellar_memo = memo;
      db.query('UPDATE orders SET stellar_memo = $1 WHERE id = $2', [memo, o.id]).catch(() => {});
    }
  }));

  return sendPaginated(res, req, data, { page, limit, total });
});

/**
 * @swagger
 * /api/orders/sales:
 *   get:
 *     summary: Get farmer's incoming sales
 *     tags: [Orders]
 */
router.get('/sales', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Farmers only', 'forbidden');
  const { page, limit, offset } = parsePagination(req);

  const { rows: countRows } = await db.query(
    `SELECT COUNT(*) as count
     FROM orders o
     JOIN products p ON p.id = o.product_id
     WHERE p.farmer_id = $1`,
    [req.user.id]
  );
  const total = parseInt(countRows[0].count, 10);

  const { rows: data } = await db.query(
    `SELECT o.*, p.name as product_name, p.is_preorder, p.preorder_delivery_date, u.name as buyer_name,
            hb.batch_code as harvest_batch_code, hb.harvest_date as harvest_batch_date, hb.notes as harvest_batch_notes,
            a.label as address_label, a.street as address_street, a.city as address_city,
            a.country as address_country, a.postal_code as address_postal_code,
            rr.status as return_status, rr.reason as return_reason, rr.reject_reason, rr.refund_tx_hash,
            (SELECT d.id FROM disputes d WHERE d.order_id = o.id) as dispute_id
     FROM orders o
     JOIN products p ON o.product_id = p.id
     JOIN users u ON o.buyer_id = u.id
     LEFT JOIN harvest_batches hb ON hb.id = p.batch_id
     LEFT JOIN addresses a ON o.address_id = a.id
     LEFT JOIN return_requests rr ON rr.order_id = o.id
     WHERE p.farmer_id = $1
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $2 OFFSET $3`,
    [req.user.id, limit, offset]
  );

  await Promise.all(data.map(async (o) => {
    if (o.status !== 'paid' || !o.stellar_tx_hash || o.stellar_memo) return;
    const memo = await getMemo(o.stellar_tx_hash);
    if (memo) {
      o.stellar_memo = memo;
      db.query('UPDATE orders SET stellar_memo = $1 WHERE id = $2', [memo, o.id]).catch(() => {});
    }
  }));

  return sendPaginated(res, req, data, { page, limit, total });
});

// GET /api/orders/:id/history — status timeline from order_status_history + escrow state (#1501)
router.get('/:id/history', auth, async (req, res) => {
  const { rows } = await db.query(
    `SELECT o.*, p.farmer_id FROM orders o JOIN products p ON o.product_id = p.id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found', 'not_found');
  if (order.buyer_id !== req.user.id && order.farmer_id !== req.user.id && req.user.role !== 'admin') {
    return err(res, 403, 'Forbidden', 'forbidden');
  }

  const { rows: history } = await db.query(
    `SELECT from_status, to_status, reason, created_at
     FROM order_status_history WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [order.id]
  );

  const escrowed = !!(order.escrow_status || (order.escrow_balance_id && String(order.escrow_balance_id).startsWith('soroban:')));
  let autoReleaseAt = null;
  if (escrowed) {
    const timeoutDays = parseInt(process.env.SOROBAN_ESCROW_TIMEOUT_DAYS || '14', 10);
    const createdMs = new Date(order.created_at).getTime();
    if (Number.isFinite(createdMs)) autoReleaseAt = new Date(createdMs + timeoutDays * 86400000).toISOString();
  }
  const failed = [...history].reverse().find((h) => h.to_status === 'failed');

  res.json({
    success: true,
    data: {
      id: order.id,
      status: order.status,
      created_at: order.created_at,
      failure_reason: failed ? failed.reason : null,
      history,
      escrow: escrowed
        ? { state: order.escrow_status || 'held', auto_release_at: autoReleaseAt }
        : null,
    },
  });
});

// PATCH /api/orders/:id/status
router.get('/:id/status', auth, async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, status FROM orders WHERE id = $1 AND buyer_id = $2',
    [req.params.id, req.user.id]
  );
  if (!rows[0]) return err(res, 404, 'Order not found', 'not_found');
  res.json({ success: true, ...rows[0] });
});

router.patch('/:id/status', auth, validate.updateOrderStatus, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Farmers only', 'forbidden');
  const { status } = req.body;
  const { rows } = await db.query(
    `SELECT o.*, p.name as product_name, p.unit, p.category, p.carbon_kg_per_unit,
            u.name as buyer_name, u.email as buyer_email, u.stellar_public_key as buyer_stellar_address,
           f.stellar_public_key as farmer_wallet, f.id as farmer_user_id
     FROM orders o
     JOIN products p ON o.product_id = p.id
     JOIN users u ON o.buyer_id = u.id
     JOIN users f ON p.farmer_id = f.id
     WHERE o.id = $1 AND p.farmer_id = $2`,
    [req.params.id, req.user.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found or not yours', 'not_found');

  const allowedNextStatuses = {
    paid: ['processing'],
    processing: ['shipped'],
    shipped: ['delivered'],
  };
  if (!allowedNextStatuses[order.status]?.includes(status)) {
    return err(res, 409, `Cannot change order status from ${order.status} to ${status}`, 'invalid_status_transition');
  }

  let updateResult;
  if (status === 'delivered') {
    updateResult = await db.query(
      'UPDATE orders SET status = $1, delivered_at = $2 WHERE id = $3 AND status = $4',
      [status, new Date().toISOString(), order.id, order.status]
    );
  } else {
    updateResult = await db.query(
      'UPDATE orders SET status = $1 WHERE id = $2 AND status = $3',
      [status, order.id, order.status]
    );
  }
  if (updateResult.rowCount === 0) {
    return err(res, 409, 'Order status changed before the update could be applied', 'invalid_status_transition');
  }

  if (status === 'completed' && order.buyer_stellar_address) {
    const rewardAmount = parseInt(process.env.REWARD_TOKENS_PER_ORDER || '100', 10);
    if (rewardAmount > 0) {
      try {
        Promise.resolve(mintRewardTokens(order.buyer_stellar_address, rewardAmount))
          .catch((e) => logger.warn(`[Rewards] Mint failed for order ${order.id} (non-fatal):`, { error: e.message }));
      } catch (e) {
        logger.warn(`[Rewards] Mint failed for order ${order.id} (non-fatal):`, { error: e.message });
      }
    }
  }

  broadcastOrderUpdate(order.buyer_id, order.id, status);

  Promise.resolve(sendStatusUpdateEmail({
    order,
    product: { name: order.product_name, unit: order.unit },
    buyer: { name: order.buyer_name, email: order.buyer_email },
    newStatus: status,
  })).catch((e) => logger.error('Status email failed:', { error: e.message }));

  Promise.resolve(sendPushToUser(order.buyer_id, {
    title: 'Order status updated',
    body: `Order #${order.id} is now ${status}`,
    url: '/orders',
  })).catch((pushErr) => logger.error('Push notification failed:', { error: pushErr.message }));

  if (status === 'delivered') {
    const estimate = estimateCarbonFootprint(
      { category: order.category, carbon_kg_per_unit: order.carbon_kg_per_unit },
      order.quantity
    );
    Promise.resolve(
      signerService.signAndSubmit({
        userId: order.farmer_user_id || req.user.id,
        purpose: 'carbon_offset_recording',
        req,
        buildTx: async ({ secretKey }) => {
          return recordCarbonOffset({
            orderId: order.id,
            kgCo2: estimate.carbonKg,
            verifierPublicKey: order.farmer_wallet,
            verifierSecret: secretKey,
          });
        },
      })
    ).catch((e) => logger.error('Carbon offset recording failed:', { error: e.message, orderId: order.id }));
  }

  res.json({ success: true, message: 'Order status updated' });
});

// POST /api/orders/:id/escrow — fund escrow for an existing pending order
router.post('/:id/escrow', auth, async (req, res) => {
  if (req.user.role !== 'buyer') return err(res, 403, 'Only buyers can fund escrow', 'forbidden');

  const { rows } = await db.query(
    `SELECT o.*, u.stellar_public_key as farmer_wallet
     FROM orders o JOIN products p ON o.product_id = p.id JOIN users u ON p.farmer_id = u.id
     WHERE o.id = $1 AND o.buyer_id = $2`,
    [req.params.id, req.user.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found', 'not_found');
  if (order.escrow_status === 'funded') return err(res, 409, 'Escrow already funded', 'already_funded');
  if (await rejectIfEscrowPaused(res)) return;

  const { rows: buyerRows } = await db.query(
    'SELECT stellar_public_key FROM users WHERE id = $1',
    [req.user.id]
  );
  const buyer = buyerRows[0];

  try {
    const timeoutDays = parseInt(process.env.SOROBAN_ESCROW_TIMEOUT_DAYS || '14', 10);
    const timeoutUnix = Math.floor(Date.now() / 1000) + timeoutDays * 24 * 60 * 60;
    const result = await signerService.signAndSubmit({
      userId: req.user.id,
      purpose: 'escrow_deposit',
      req,
      buildTx: async ({ secretKey }) => {
        return invokeEscrowContract({
          action: 'deposit',
          senderSecret: secretKey,
          orderId: Number(order.id),
          buyerPublicKey: buyer.stellar_public_key,
          farmerPublicKey: order.farmer_wallet,
          amount: order.total_price,
          timeoutUnix,
          userId: req.user.id,
        });
      },
    });
    await db.query(
      'UPDATE orders SET status = $1, stellar_tx_hash = $2, escrow_balance_id = $3, escrow_status = $4, timeout_unix = $5 WHERE id = $6',
      ['paid', result.txHash, `soroban:${order.id}`, 'funded', timeoutUnix, order.id]
    );
    broadcastOrderUpdate(order.buyer_id, order.id, 'paid');
    return res.json({ success: true, txHash: result.txHash });
  } catch (e) {
    return res.status(402).json({ success: false, message: 'Escrow funding failed: ' + e.message, code: 'escrow_failed' });
  }
});

// POST /api/orders/:id/dispute
router.post('/:id/dispute', auth, disputeLimit, async (req, res) => {
  const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  const order = rows[0];
  if (!order || (order.buyer_id !== req.user.id && req.user.role !== 'farmer'))
    return err(res, 403, 'Forbidden', 'forbidden');
  if (!String(order.escrow_balance_id || '').startsWith('soroban:'))
    return err(res, 400, 'Not a Soroban order', 'invalid_state');

  try {
    const result = await signerService.signAndSubmit({
      userId: req.user.id,
      purpose: 'order_dispute',
      req,
      buildTx: async ({ secretKey }) => {
        return invokeEscrowContract({
          action: 'dispute',
          senderSecret: secretKey,
          orderId: Number(order.id),
          userId: req.user.id,
        });
      },
    });
    return res.json({ success: true, txHash: result.txHash });
  } catch (e) {
    return res.status(402).json({ success: false, message: e.message });
  }
});

// POST /api/orders/:id/refund
router.post('/:id/refund', auth, async (req, res) => {
  if (req.user.role !== 'buyer') return err(res, 403, 'Buyers only', 'forbidden');
  const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 AND buyer_id = $2', [req.params.id, req.user.id]);
  const order = rows[0];
  if (!order || !String(order.escrow_balance_id || '').startsWith('soroban:'))
    return err(res, 400, 'Not a Soroban order', 'invalid_state');

  try {
    const result = await signerService.signAndSubmit({
      userId: req.user.id,
      purpose: 'order_refund',
      req,
      buildTx: async ({ secretKey }) => {
        return invokeEscrowContract({
          action: 'refund',
          senderSecret: secretKey,
          orderId: Number(order.id),
          userId: req.user.id,
        });
      },
    });
    // Record the settlement separately: stellar_tx_hash keeps the buyer's
    // original payment transaction and must never be overwritten.
    await db.query(
      'UPDATE orders SET escrow_status = $1, settlement_tx_hash = $2, settlement_type = $3, settled_at = CURRENT_TIMESTAMP WHERE id = $4',
      ['refunded', result.txHash, 'refund', order.id]
    );
    return res.json({ success: true, txHash: result.txHash });
  } catch (e) {
    const escrowErr = parseEscrowError(e, 'soroban');
    if (escrowErr) {
      return res.status(escrowErr.httpStatus).json({ success: false, message: 'Refund failed: ' + escrowErr.userMessage, code: escrowErr.code });
    }
    return res.status(402).json({ success: false, message: 'Refund failed: ' + e.message, code: 'refund_failed' });
  }
});

// Loads an order owned (through its product) by the calling farmer, or null.
async function getFarmerOrder(orderId, farmerId) {
  const { rows } = await db.query(
    `SELECT o.*, p.is_preorder, p.preorder_delivery_date
     FROM orders o JOIN products p ON o.product_id = p.id
     WHERE o.id = $1 AND p.farmer_id = $2`,
    [orderId, farmerId]
  );
  return rows[0] || null;
}

// Claims a classic Stellar claimable balance held for an order and marks it claimed.
async function claimOrderBalance(res, order, farmerId, message) {
  if (String(order.escrow_balance_id || '').startsWith('soroban:')) {
    return err(res, 400, 'Soroban escrow is released by the buyer, not claimed', 'invalid_state');
  }
  try {
    const { txHash } = await signerService.signAndSubmit({
      userId: farmerId,
      purpose: 'order_claim_balance',
      buildTx: async ({ secretKey }) => {
        return claimBalance({
          claimantSecret: secretKey,
          balanceId: order.escrow_balance_id,
        });
      },
    });
    // Record the settlement separately: stellar_tx_hash keeps the buyer's
    // original payment transaction and must never be overwritten.
    await db.query(
      'UPDATE orders SET escrow_status = $1, settlement_tx_hash = $2, settlement_type = $3, settled_at = CURRENT_TIMESTAMP WHERE id = $4',
      ['claimed', txHash, 'claim', order.id]
    );
    return res.json({ success: true, txHash, ...(message && { message }) });
  } catch (e) {
    return res.status(402).json({ success: false, message: 'Claim failed: ' + e.message, code: 'claim_failed' });
  }
}

// POST /api/orders/:id/claim — farmer claims escrow after delivery
router.post('/:id/claim', auth, async (req, res) => {
  if (req.user.role !== 'farmer') return err(res, 403, 'Only farmers can claim escrow', 'forbidden');

  const order = await getFarmerOrder(req.params.id, req.user.id);
  if (!order) return err(res, 404, 'Order not found or not yours', 'not_found');
  if (order.escrow_status !== 'funded' || !order.escrow_balance_id) {
    return err(res, 400, 'No funded escrow on this order', 'invalid_state');
  }
  if (order.status !== 'delivered') {
    return err(res, 400, 'Order must be marked delivered before claiming', 'invalid_state');
  }

  return claimOrderBalance(res, order, req.user.id);
});

// POST /api/orders/:id/claim-preorder — farmer claims a pre-order hold on/after the delivery date
router.post('/:id/claim-preorder', auth, async (req, res) => {
  if (req.user.role !== 'farmer') {
    return err(res, 403, 'Only farmers can claim pre-order payments', 'forbidden');
  }

  const order = await getFarmerOrder(req.params.id, req.user.id);
  if (!order) return err(res, 404, 'Order not found or not yours', 'not_found');
  if (!order.is_preorder) return err(res, 400, 'Order is not a pre-order', 'invalid_state');
  if (!order.preorder_delivery_date) return err(res, 400, 'Pre-order delivery date is missing', 'invalid_state');
  if (order.escrow_status !== 'funded' || !order.escrow_balance_id) {
    return err(res, 400, 'No pre-order claimable balance available', 'invalid_state');
  }
  const unlockAtUnix = parsePreorderUnlockUnix(order.preorder_delivery_date);
  if (!unlockAtUnix || unlockAtUnix > Math.floor(Date.now() / 1000)) {
    return err(res, 400, 'Cannot claim before delivery date', 'preorder_not_deliverable');
  }

  return claimOrderBalance(res, order, req.user.id, 'Pre-order payment claimed');
});

// GET /api/orders/:id/payment-link — returns a SEP-0007 URI for the order
router.get('/:id/payment-link', auth, async (req, res) => {
  const { rows } = await db.query(
    `SELECT o.*, p.name AS product_name, u.stellar_public_key AS farmer_public_key
     FROM orders o
     JOIN products p ON o.product_id = p.id
     JOIN users u ON p.farmer_id = u.id
     WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found', 'not_found');
  if (order.buyer_id !== req.user.id && req.user.role !== 'admin')
    return err(res, 403, 'Forbidden', 'forbidden');
  if (order.status !== 'pending') return err(res, 409, 'Order is no longer awaiting payment', 'invalid_order_state');
  if (Date.now() - new Date(order.created_at).getTime() >= 30 * 60 * 1000)
    return err(res, 410, 'Payment link has expired', 'payment_link_expired');

  const link = generatePaymentLink({
    destination: order.farmer_public_key,
    amount: String(order.total_price),
    assetCode: 'XLM',
    assetIssuer: '',
    memo: `order:${order.id}`,
  });
  res.json({
    success: true,
    paymentLink: link,
    orderId: order.id,
    expiresAt: new Date(new Date(order.created_at).getTime() + 30 * 60 * 1000).toISOString(),
  });
});

// Non-custodial checkout (FE-15). The order is created with payment_method
// 'sep7' (pending, no server-side signing); the buyer's external wallet then
// signs the XDR returned by /prepare and hands it back to /submit.
const EXTERNAL_PAY_WINDOW_MS = 30 * 60 * 1000;
const externalNetworkPassphrase = isTestnet ? StellarSdk.Networks.TESTNET : StellarSdk.Networks.PUBLIC;

async function loadExternalPayOrder(req, res) {
  const { rows } = await db.query(
    `SELECT o.*, u.stellar_public_key AS farmer_public_key
     FROM orders o JOIN products p ON o.product_id = p.id JOIN users u ON p.farmer_id = u.id
     WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found', 'not_found');
  if (order.buyer_id !== req.user.id) return err(res, 403, 'Forbidden', 'forbidden');
  if (order.status !== 'pending') return err(res, 409, 'Order is no longer awaiting payment', 'invalid_order_state');
  if (Date.now() - new Date(order.created_at).getTime() >= EXTERNAL_PAY_WINDOW_MS)
    return err(res, 410, 'Payment window has expired', 'payment_link_expired');
  return order;
}

// POST /api/orders/:id/prepare — build an unsigned payment XDR for an external wallet
router.post('/:id/prepare', auth, async (req, res) => {
  const publicKey = String(req.body?.public_key || '');
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey))
    return err(res, 400, 'A valid Stellar public key is required', 'validation_error');
  const order = await loadExternalPayOrder(req, res);
  if (!order || res.headersSent) return;
  try {
    const source = await horizonServer.loadAccount(publicKey);
    const tx = new StellarSdk.TransactionBuilder(source, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: externalNetworkPassphrase,
    })
      .addOperation(
        StellarSdk.Operation.payment({
          destination: order.farmer_public_key,
          asset: StellarSdk.Asset.native(),
          amount: Number(order.total_price).toFixed(7),
        })
      )
      .addMemo(StellarSdk.Memo.text(`order:${order.id}`))
      .setTimeout(300)
      .build();
    res.json({
      success: true,
      xdr: tx.toXDR(),
      networkPassphrase: externalNetworkPassphrase,
      network: isTestnet ? 'TESTNET' : 'PUBLIC',
    });
  } catch (e) {
    if (e?.response?.status === 404) return err(res, 400, 'Source account not found on the network', 'account_not_found');
    logger.error('[orders] prepare external payment failed', { error: e.message });
    return err(res, 502, 'Unable to prepare transaction', 'prepare_failed');
  }
});

// POST /api/orders/:id/submit — verify and submit the externally signed XDR
router.post('/:id/submit', auth, async (req, res) => {
  const signedXdr = String(req.body?.signed_xdr || '');
  if (!signedXdr) return err(res, 400, 'signed_xdr is required', 'validation_error');
  const order = await loadExternalPayOrder(req, res);
  if (!order || res.headersSent) return;

  let tx;
  try {
    tx = StellarSdk.TransactionBuilder.fromXDR(signedXdr, externalNetworkPassphrase);
  } catch {
    return err(res, 400, 'Invalid transaction XDR', 'invalid_xdr');
  }
  // The signed tx must be exactly the payment /prepare built: one native payment
  // of the order total to the farmer, tagged with this order's memo.
  const op = tx.operations?.[0];
  const memoOk = tx.memo?.type === 'text' && String(tx.memo.value) === `order:${order.id}`;
  if (
    tx.operations?.length !== 1 ||
    op.type !== 'payment' ||
    op.destination !== order.farmer_public_key ||
    !op.asset.isNative() ||
    Number(op.amount) !== Number(Number(order.total_price).toFixed(7)) ||
    !memoOk
  )
    return err(res, 400, 'Transaction does not match this order', 'xdr_mismatch');

  try {
    const result = await horizonServer.submitTransaction(tx);
    await transition(order.id, 'pending', 'paid', { actor: req.user.id, reason: 'external_wallet_payment' });
    await db.query('UPDATE orders SET stellar_tx_hash = $1 WHERE id = $2', [result.hash, order.id]);
    res.json({ success: true, orderId: order.id, txHash: result.hash, totalPrice: order.total_price });
  } catch (e) {
    const codes = e?.response?.data?.extras?.result_codes;
    logger.warn('[orders] external payment submission failed', { error: e.message, codes });
    return err(res, 402, 'Transaction submission failed', 'payment_failed');
  }
});

// GET /api/orders/stream — SSE for real-time order status (auth via ?token= query param)
router.get('/stream', orderStream);

// GET /api/orders/:id/carbon — on-chain carbon offset record + shareable certificate URL
router.get('/:id/carbon', auth, async (req, res) => {
  const { rows } = await db.query(
    `SELECT o.id, o.buyer_id, p.farmer_id
     FROM orders o JOIN products p ON o.product_id = p.id
     WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return err(res, 404, 'Order not found', 'not_found');
  if (order.buyer_id !== req.user.id && order.farmer_id !== req.user.id && req.user.role !== 'admin') {
    return err(res, 403, 'Forbidden', 'forbidden');
  }

  try {
    const sim = await getCarbonOffset(order.id);
    const offset = sim && typeof sim === 'object' && 'success' in sim ? (sim.success ? sim.result : null) : sim;
    if (!offset) {
      return err(res, 404, 'No carbon offset record found for this order', 'not_found');
    }
    const base = process.env.FRONTEND_URL || process.env.FRONTEND_ORIGIN || '';
    res.json({
      success: true,
      data: {
        ...offset,
        kg_co2: Number(offset.kg_co2 ?? 0),
        order_id: Number(offset.order_id ?? order.id),
        contractId: process.env.SOROBAN_CARBON_OFFSET_CONTRACT_ID || null,
        certificateUrl: `${base}/orders/${order.id}/carbon-certificate`,
      },
    });
  } catch (e) {
    err(res, 502, `Failed to fetch carbon offset record: ${e.message}`, 'rpc_error');
  }
});

module.exports = router;
module.exports.couponNowExpression = () => couponNowExpression(db);
module.exports.broadcastOrderUpdate = broadcastOrderUpdate;
