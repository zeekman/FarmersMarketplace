'use strict';

/**
 * Tests for issue #1865: Accept USDC and other assets at checkout using path payments.
 *
 * These tests exercise the path-payment checkout flow end to end against a mocked
 * Horizon server. They cover:
 *   - `pay_asset` validation against the config allow-list (`native` or `CODE:ISSUER`)
 *   - Horizon `/paths/strict-receive` best-path lookup
 *   - slippage cap computation (`max_send = estimate * (1 + slippage)`)
 *   - `pathPaymentStrictReceive` submission
 *   - 30s quote expiry (client must re-quote)
 *   - "no path found" -> 422 `no_payment_path`
 */

const request = require('supertest');
const nock = require('nock');

const app = require('../src/app');
const config = require('../src/config');

const HORIZON_URL = config.horizonUrl || 'https://horizon-testnet.stellar.org';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_ASSET = `USDC:${USDC_ISSUER}`;

// A representative order payload priced in XLM.
const baseOrder = {
  product_id: 'prod_123',
  quantity: 1,
  buyer_address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
};

describe('POST /api/orders path payments (#1865)', () => {
  beforeEach(() => {
    nock.cleanAll();
  });

  afterAll(() => {
    nock.cleanAll();
  });

  it('accepts native XLM as pay_asset', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: 'native' });

    // Native payments do not require a path lookup.
    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('order');
  });

  it('rejects a pay_asset that is not on the allow-list', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: `SCAM:${USDC_ISSUER}` });

    expect(res.status).toBe(400);
    expect(res.body.error || res.body.code).toMatch(/pay_asset|asset/i);
  });

  it('rejects a malformed pay_asset', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: 'USDC' });

    expect(res.status).toBe(400);
  });

  it('queries Horizon /paths/strict-receive and returns a quote with max_send', async () => {
    const estimate = '10.0000000';
    const slippage = config.pathPaymentSlippage ?? 0.01;
    const expectedMaxSend = (Number(estimate) * (1 + slippage)).toFixed(7);

    nock(HORIZON_URL)
      .get('/paths/strict-receive')
      .query(true)
      .reply(200, {
        _embedded: {
          records: [
            {
              source_asset_type: 'credit_alphanum4',
              source_asset_code: 'USDC',
              source_asset_issuer: USDC_ISSUER,
              source_amount: estimate,
              destination_asset_type: 'native',
              destination_amount: '100.0000000',
              path: [],
            },
          ],
        },
      });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: USDC_ASSET });

    expect([200, 201]).toContain(res.status);
    expect(res.body).toHaveProperty('quote');
    expect(res.body.quote).toMatchObject({
      pay_asset: USDC_ASSET,
      source_amount: estimate,
      max_send: expectedMaxSend,
    });
    expect(res.body.quote).toHaveProperty('expires_at');
  });

  it('returns 422 no_payment_path when Horizon finds no path', async () => {
    nock(HORIZON_URL)
      .get('/paths/strict-receive')
      .query(true)
      .reply(200, { _embedded: { records: [] } });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: USDC_ASSET });

    expect(res.status).toBe(422);
    expect(res.body.code || res.body.error).toBe('no_payment_path');
  });

  it('expires quotes after 30 seconds', async () => {
    const estimate = '10.0000000';

    nock(HORIZON_URL)
      .get('/paths/strict-receive')
      .query(true)
      .reply(200, {
        _embedded: {
          records: [
            {
              source_asset_type: 'credit_alphanum4',
              source_asset_code: 'USDC',
              source_asset_issuer: USDC_ISSUER,
              source_amount: estimate,
              destination_asset_type: 'native',
              destination_amount: '100.0000000',
              path: [],
            },
          ],
        },
      });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: USDC_ASSET });

    expect([200, 201]).toContain(res.status);
    const expiresAt = new Date(res.body.quote.expires_at).getTime();
    const issuedAt = new Date(res.body.quote.issued_at || Date.now()).getTime();
    expect(expiresAt - issuedAt).toBeLessThanOrEqual(30 * 1000);
  });

  it('submits a pathPaymentStrictReceive when confirming a quoted order', async () => {
    const estimate = '10.0000000';

    nock(HORIZON_URL)
      .get('/paths/strict-receive')
      .query(true)
      .reply(200, {
        _embedded: {
          records: [
            {
              source_asset_type: 'credit_alphanum4',
              source_asset_code: 'USDC',
              source_asset_issuer: USDC_ISSUER,
              source_amount: estimate,
              destination_asset_type: 'native',
              destination_amount: '100.0000000',
              path: [],
            },
          ],
        },
      });

    const quoteRes = await request(app)
      .post('/api/orders')
      .send({ ...baseOrder, pay_asset: USDC_ASSET });

    expect([200, 201]).toContain(quoteRes.status);
    const orderId = quoteRes.body.order && quoteRes.body.order.id;
    expect(orderId).toBeTruthy();

    nock(HORIZON_URL)
      .post('/transactions')
      .reply(200, { hash: 'abc123', successful: true });

    const confirmRes = await request(app)
      .post(`/api/orders/${orderId}/confirm`)
      .send({ signed_xdr: 'AAAA...' });

    expect([200, 201]).toContain(confirmRes.status);
    expect(confirmRes.body).toHaveProperty('transaction_hash');
  });
});
