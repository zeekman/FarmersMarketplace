/**
 * Unit & integration tests for multi-asset checkout via Stellar path payments (#1865).
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-jest';
process.env.NODE_ENV = 'test';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USDC_ASSET = `USDC:${USDC_ISSUER}`;
const OTHER_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const UNLISTED_ASSET = `FOO:${OTHER_ISSUER}`;

jest.mock('../middleware/auth', () => {
  const jwtLib = require('jsonwebtoken');
  return (req, res, next) => {
    const header = req.headers.authorization;
    if (!header) return res.status(401).json({ error: 'unauthorized' });
    try {
      req.user = jwtLib.verify(header.replace('Bearer ', ''), process.env.JWT_SECRET);
      next();
    } catch {
      res.status(401).json({ error: 'unauthorized' });
    }
  };
});

jest.mock('../middleware/requireEmailVerified', () => (req, res, next) => next());
jest.mock('../middleware/rateLimitPerUser', () => () => (req, res, next) => next());

jest.mock('../services/signerService', () => ({
  signAndSubmit: jest.fn(async ({ buildTx }) => {
    const res = await buildTx({ secretKey: 'SSECRETBUYER' });
    return typeof res === 'string' ? { txHash: res } : res;
  }),
}));

jest.mock('../routes/coupons', () => ({
  getTierPrice: jest.fn(),
  reserveCoupon: jest.fn(),
  releaseCoupon: jest.fn(),
}));

jest.mock('../utils/rewardTokens', () => ({
  getRewardSummary: jest.fn(),
  maxRedeemableTokens: jest.fn(() => 0),
  redeemRewardTokens: jest.fn(),
  reissueRedeemedTokens: jest.fn(),
}));

const mockDb = jest.requireMock('../db/schema');
const stellar = jest.requireMock('../utils/stellar');
const idempotency = jest.requireMock('../utils/idempotency');
const geocheck = jest.requireMock('../utils/geocheck');
const signerService = jest.requireMock('../services/signerService');
const ordersRouter = require('../routes/orders');
const {
  parsePayAsset,
  validatePayAsset,
  computeMaxSend,
  createSignedQuote,
  verifySignedQuote,
} = require('../utils/pathPayments');

const app = express();
app.use(express.json());
app.use('/api/orders', ordersRouter);

const buyerToken = jwt.sign(
  { id: 2, role: 'buyer', email_verified_at: new Date().toISOString() },
  process.env.JWT_SECRET
);

const product = {
  id: 10,
  name: 'Organic Apples',
  price: 10,
  quantity: 20,
  active: true,
  farmer_id: 1,
  farmer_wallet: 'GFARMERWALLET123',
  low_stock_threshold: 5,
  low_stock_alerted: 0,
};

const buyer = {
  id: 2,
  name: 'Alice Buyer',
  email: 'alice@example.com',
  stellar_public_key: 'GBUYERWALLET123',
  referred_by: null,
  referral_bonus_sent: 0,
};

const farmer = {
  id: 1,
  name: 'Bob Farmer',
  email: 'bob@example.com',
  stellar_public_key: 'GFARMERWALLET123',
};

function mockOrderSuccessDbQueries(orderId = 101) {
  mockDb.query
    .mockResolvedValueOnce({ rows: [product], rowCount: 1 }) // product lookup
    .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 }) // buyer lookup
    .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 }) // bundle discount check
    .mockResolvedValueOnce({ rows: [{ quantity: 18 }], rowCount: 1 }) // stock reservation
    .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // fiat rate snapshot
    .mockResolvedValueOnce({ rows: [{ id: orderId }], rowCount: 1 }) // insert order
    .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // update order paid
    .mockResolvedValueOnce({ rows: [farmer], rowCount: 1 }) // farmer lookup
    .mockResolvedValueOnce({ rows: [{ quantity: 18, low_stock_threshold: 5, low_stock_alerted: 0 }], rowCount: 1 }); // low stock check
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ALLOWED_PAY_ASSETS;
  delete process.env.PATH_PAYMENT_SLIPPAGE_PCT;
  delete process.env.PATH_QUOTE_TTL_SECONDS;
  mockDb.query = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  idempotency.claimIdempotencyKey.mockResolvedValue({ status: 'claimed' });
  idempotency.releaseIdempotencyKey.mockResolvedValue(undefined);
  idempotency.cacheResponse.mockResolvedValue(undefined);
  idempotency.hashRequestBody.mockReturnValue('mock-request-hash');
  geocheck.checkGeoFence.mockResolvedValue({ allowed: true });
  geocheck.checkCoordinateGeoFence.mockReturnValue({ allowed: true });
  signerService.signAndSubmit.mockImplementation(async ({ buildTx }) => {
    const res = await buildTx({ secretKey: 'SSECRETBUYER' });
    return typeof res === 'string' ? { txHash: res } : res;
  });
  stellar.getBalance.mockResolvedValue(1000);
  stellar.sendPayment.mockResolvedValue('NATIVE_TX_HASH');
  stellar.pathPayment.mockResolvedValue('PATH_TX_HASH');
  stellar.invokeEscrowContract.mockResolvedValue({ txHash: 'ESCROW_DEPOSIT_TX' });
  stellar.getPathPaymentEstimate.mockResolvedValue({
    sourceAmount: 2.5,
    path: [{ asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: OTHER_ISSUER }],
  });
  stellar.getPlatformFeeInfo.mockImplementation((amount) => ({
    feePercent: 0,
    feeAmount: 0,
    farmerAmount: amount,
  }));
  stellar.mintRewardTokens.mockResolvedValue(null);
});

describe('pathPayments utility helpers', () => {
  it('parses native and valid CODE:ISSUER assets and rejects malformed formats', () => {
    expect(parsePayAsset('native')).toEqual({ raw: 'native', isNative: true, code: 'XLM', issuer: null });
    expect(parsePayAsset(USDC_ASSET)).toEqual({
      raw: USDC_ASSET,
      isNative: false,
      code: 'USDC',
      issuer: USDC_ISSUER,
    });
    expect(() => parsePayAsset('USDC')).toThrow();
    expect(() => parsePayAsset('USDC:NOT_A_KEY')).toThrow();
    expect(() => parsePayAsset('')).toThrow();
  });

  it('validates pay_asset against ALLOWED_PAY_ASSETS allow-list', () => {
    expect(validatePayAsset('native').isNative).toBe(true);
    expect(validatePayAsset(USDC_ASSET).code).toBe('USDC');
    expect(() => validatePayAsset(UNLISTED_ASSET)).toThrow(/not in the allowed/i);

    process.env.ALLOWED_PAY_ASSETS = `native,${UNLISTED_ASSET}`;
    expect(validatePayAsset(UNLISTED_ASSET).code).toBe('FOO');
    expect(() => validatePayAsset(USDC_ASSET)).toThrow(/not in the allowed/i);
  });

  it('computes max_send with configurable slippage cap', () => {
    expect(computeMaxSend(10, 0.5)).toBe(10.05);
    expect(computeMaxSend(10, 2)).toBe(10.2);
    expect(computeMaxSend(1.1234567, 1)).toBe(1.1346913);
  });

  it('issues 30s signed quotes and rejects expired, tampered, or mismatched quotes', () => {
    const now = 1_700_000_000_000;
    const quote = createSignedQuote({
      payAsset: USDC_ASSET,
      destAmount: 20,
      sourceAmount: 2.5,
      maxSend: 2.5125,
      slippagePct: 0.5,
      nowMs: now,
    });
    expect(quote.ttlSeconds).toBe(30);

    // Valid within 30s
    const verified = verifySignedQuote(quote.quoteId, {
      expectedPayAsset: USDC_ASSET,
      expectedDestAmount: 20,
      nowMs: now + 29_999,
    });
    expect(verified.max_send).toBe(2.5125);

    // Expired after 30s
    expect(() =>
      verifySignedQuote(quote.quoteId, {
        expectedPayAsset: USDC_ASSET,
        expectedDestAmount: 20,
        nowMs: now + 30_001,
      })
    ).toThrow(/expired/i);

    // Tampered signature
    expect(() =>
      verifySignedQuote(`${quote.quoteId}tampered`, {
        expectedPayAsset: USDC_ASSET,
        expectedDestAmount: 20,
        nowMs: now + 1000,
      })
    ).toThrow(/signature/i);

    // Mismatched amount
    expect(() =>
      verifySignedQuote(quote.quoteId, {
        expectedPayAsset: USDC_ASSET,
        expectedDestAmount: 99,
        nowMs: now + 1000,
      })
    ).toThrow(/does not match/i);
  });
});

describe('GET /api/orders/path-estimate', () => {
  it('returns 30s signed quote with max_send using configured slippage', async () => {
    process.env.PATH_PAYMENT_SLIPPAGE_PCT = '1.5';
    const res = await request(app)
      .get('/api/orders/path-estimate')
      .query({ pay_asset: USDC_ASSET, amount_xlm: '20' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.pay_asset).toBe(USDC_ASSET);
    expect(res.body.source_amount).toBe(2.5);
    expect(res.body.slippage_pct).toBe(1.5);
    expect(res.body.max_send).toBe(2.5375);
    expect(res.body.send_max).toBe(2.5375);
    expect(res.body.ttl_seconds).toBe(30);
    expect(res.body.quote_id).toBeTruthy();
    expect(new Date(res.body.expires_at).getTime() - new Date(res.body.quoted_at).getTime()).toBe(30_000);
  });

  it('rejects unlisted pay_asset with 400 unsupported_pay_asset', async () => {
    const res = await request(app)
      .get('/api/orders/path-estimate')
      .query({ pay_asset: UNLISTED_ASSET, amount_xlm: '20' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_pay_asset');
  });

  it('returns 422 no_payment_path when Horizon finds no path', async () => {
    const noPathErr = new Error('No payment path found from USDC to XLM');
    noPathErr.code = 'no_path';
    stellar.getPathPaymentEstimate.mockRejectedValueOnce(noPathErr);

    const res = await request(app)
      .get('/api/orders/path-estimate')
      .query({ pay_asset: USDC_ASSET, amount_xlm: '20' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('no_payment_path');
  });
});

describe('POST /api/orders with pay_asset path payments', () => {
  it('accepts pay_asset=native and processes standard XLM payment', async () => {
    mockOrderSuccessDbQueries(201);

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440201')
      .send({ product_id: 10, quantity: 2, pay_asset: 'native' });

    expect(res.status).toBe(201);
    expect(res.body.payAsset).toBe('native');
    expect(res.body.txHash).toBe('NATIVE_TX_HASH');
    expect(stellar.sendPayment).toHaveBeenCalledTimes(1);
    expect(stellar.pathPayment).not.toHaveBeenCalled();
  });

  it('accepts allow-listed pay_asset=USDC:ISSUER, applies slippage cap, and submits pathPayment', async () => {
    process.env.PATH_PAYMENT_SLIPPAGE_PCT = '2';
    mockOrderSuccessDbQueries(202);

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440202')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET });

    expect(res.status).toBe(201);
    expect(res.body.payAsset).toBe(USDC_ASSET);
    expect(res.body.maxSend).toBe(2.55); // 2.5 * 1.02
    expect(res.body.txHash).toBe('PATH_TX_HASH');
    expect(stellar.getPathPaymentEstimate).toHaveBeenCalledWith({
      sourceAssetCode: 'USDC',
      sourceAssetIssuer: USDC_ISSUER,
      destAmount: 20,
    });
    expect(stellar.pathPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceAssetCode: 'USDC',
        sourceAssetIssuer: USDC_ISSUER,
        sendMax: 2.55,
        receiverPublicKey: product.farmer_wallet,
        destAmount: 20,
        path: [{ asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: OTHER_ISSUER }],
      })
    );
  });

  it('rejects non-allow-listed pay_asset with 400 unsupported_pay_asset', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440203')
      .send({ product_id: 10, quantity: 2, pay_asset: UNLISTED_ASSET });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_pay_asset');
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  it('returns 422 no_payment_path when Horizon returns no path and persists no order', async () => {
    const noPathErr = new Error('No payment path found from USDC to XLM');
    noPathErr.code = 'no_path';
    stellar.getPathPaymentEstimate.mockRejectedValueOnce(noPathErr);

    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440204')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('no_payment_path');
    expect(stellar.pathPayment).not.toHaveBeenCalled();
    const insertCall = mockDb.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO orders'));
    expect(insertCall).toBeUndefined();
  });

  it('accepts a fresh 30s quote_id and rejects an expired quote (>30s) with 422 quote_expired', async () => {
    const freshQuote = createSignedQuote({
      payAsset: USDC_ASSET,
      destAmount: 20,
      sourceAmount: 2.5,
      maxSend: 2.5125,
      slippagePct: 0.5,
      nowMs: Date.now(),
    });
    mockOrderSuccessDbQueries(205);

    const okRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440205')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, quote_id: freshQuote.quoteId });

    expect(okRes.status).toBe(201);
    expect(okRes.body.maxSend).toBe(2.5125);

    const expiredQuote = createSignedQuote({
      payAsset: USDC_ASSET,
      destAmount: 20,
      sourceAmount: 2.5,
      maxSend: 2.5125,
      slippagePct: 0.5,
      nowMs: Date.now() - 35_000,
    });
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 });

    const expiredRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440206')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, quote_id: expiredQuote.quoteId });

    expect(expiredRes.status).toBe(422);
    expect(expiredRes.body.code).toBe('quote_expired');
  });

  it('converts USDC to XLM before depositing into Soroban escrow (Convert-then-Escrow)', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 }) // product lookup
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 }) // buyer lookup
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 }) // bundle discount check
      .mockResolvedValueOnce({ rows: [{ quantity: 18 }], rowCount: 1 }) // stock reservation
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // fiat rate snapshot
      .mockResolvedValueOnce({ rows: [{ id: 207 }], rowCount: 1 }) // insert order
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // cooperative lookup
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // update order paid+escrow
      .mockResolvedValueOnce({ rows: [farmer], rowCount: 1 }) // farmer lookup
      .mockResolvedValueOnce({ rows: [{ quantity: 18, low_stock_threshold: 5, low_stock_alerted: 0 }], rowCount: 1 });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440207')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, use_soroban_escrow: true });

    expect(res.status).toBe(201);
    expect(res.body.sorobanEscrow).toBe(true);
    expect(res.body.conversionTxHash).toBe('PATH_TX_HASH');
    expect(res.body.txHash).toBe('ESCROW_DEPOSIT_TX');
    expect(stellar.pathPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceAssetCode: 'USDC',
        sourceAssetIssuer: USDC_ISSUER,
        receiverPublicKey: buyer.stellar_public_key,
        destAmount: 20,
      })
    );
    expect(stellar.invokeEscrowContract).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'deposit',
        orderId: 207,
        buyerPublicKey: buyer.stellar_public_key,
        farmerPublicKey: product.farmer_wallet,
        amount: 20,
      })
    );
  });

  it('rejects malformed pay_asset with 400 invalid_pay_asset', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440208')
      .send({ product_id: 10, quantity: 2, pay_asset: 'USDC:NOT_A_KEY' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_pay_asset');
  });

  it('rejects tampered quote_id with 400 invalid_quote and mismatched quote_id with 422 quote_mismatch', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 });

    const badSigRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440209')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, quote_id: 'abc.invalid' });

    expect(badSigRes.status).toBe(400);
    expect(badSigRes.body.code).toBe('invalid_quote');

    const wrongAmountQuote = createSignedQuote({
      payAsset: USDC_ASSET,
      destAmount: 99,
      sourceAmount: 10,
      maxSend: 10.05,
      slippagePct: 0.5,
      nowMs: Date.now(),
    });
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 });

    const mismatchRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440210')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, quote_id: wrongAmountQuote.quoteId });

    expect(mismatchRes.status).toBe(422);
    expect(mismatchRes.body.code).toBe('quote_mismatch');
  });

  it('rejects order with 422 slippage_exceeded when live DEX rate exceeds quoted max_send', async () => {
    const tightQuote = createSignedQuote({
      payAsset: USDC_ASSET,
      destAmount: 20,
      sourceAmount: 2.0,
      maxSend: 2.01,
      slippagePct: 0.5,
      nowMs: Date.now(),
    });
    stellar.getPathPaymentEstimate.mockResolvedValueOnce({ sourceAmount: 2.5, path: [] });
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440211')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET, quote_id: tightQuote.quoteId });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('slippage_exceeded');
    expect(stellar.pathPayment).not.toHaveBeenCalled();
  });

  it('deletes pending order and restores stock with 422 no_payment_path if pathPayment submission fails', async () => {
    stellar.pathPayment.mockRejectedValueOnce(new Error('op_over_sendmax'));
    mockDb.query
      .mockResolvedValueOnce({ rows: [product], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [buyer], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ quantity: 18 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 212 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // DELETE FROM orders
      .mockResolvedValueOnce({ rows: [{ quantity: 20 }], rowCount: 1 }); // restore stock

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${buyerToken}`)
      .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440212')
      .send({ product_id: 10, quantity: 2, pay_asset: USDC_ASSET });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('no_payment_path');
    const deleteCall = mockDb.query.mock.calls.find(([sql]) => sql.includes('DELETE FROM orders'));
    expect(deleteCall).toBeDefined();
  });
});
