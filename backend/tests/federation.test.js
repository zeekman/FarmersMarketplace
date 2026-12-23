'use strict';

const request = require('supertest');
const app = require('../src/app');

describe('SEP-1 stellar.toml', () => {
  it('serves a complete stellar.toml with SEP-1 headers', async () => {
    const res = await request(app).get('/.well-known/stellar.toml');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.headers['access-control-allow-origin']).toBe('*');

    const toml = res.text;
    expect(toml).toMatch(/^NETWORK_PASSPHRASE\s*=\s*".+"/m);
    expect(toml).toMatch(/^FEDERATION_SERVER\s*=\s*"https?:\/\/.+"/m);
    expect(toml).toMatch(/^SIGNING_KEY\s*=\s*"G[A-Z2-7]{55}"/m);
    expect(toml).toMatch(/^WEB_AUTH_ENDPOINT\s*=\s*"https?:\/\/.+"/m);
    expect(toml).toMatch(/^ORG_NAME\s*=\s*".+"/m);
    expect(toml).toMatch(/^ORG_URL\s*=\s*"https?:\/\/.+"/m);
    expect(toml).toMatch(/^ORG_DESCRIPTION\s*=\s*".+"/m);
    expect(toml).toMatch(/^ORG_SUPPORT_EMAIL\s*=\s*".+@.+\..+"/m);
    expect(toml).toMatch(/^\[\[CURRENCIES\]\]/m);
  });
});

describe('Federation endpoint', () => {
  it('returns 404 JSON for an unknown name', async () => {
    const res = await request(app).get('/federation').query({
      q: 'definitely-unknown-user*example.com',
      type: 'name',
    });

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual(
      expect.objectContaining({ error: expect.any(String) })
    );
  });

  it('handles type=id lookups', async () => {
    const res = await request(app).get('/federation').query({
      q: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      type: 'id',
    });

    expect([200, 404]).toContain(res.status);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    if (res.status === 200) {
      expect(res.body).toEqual(
        expect.objectContaining({
          stellar_address: expect.any(String),
          account_id: expect.any(String),
        })
      );
    } else {
      expect(res.body).toEqual(
        expect.objectContaining({ error: expect.any(String) })
      );
    }
  });
});
