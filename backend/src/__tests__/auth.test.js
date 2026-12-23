/**
 * Integration tests for auth endpoints.
 */

process.env.JWT_SECRET = 'test-secret-for-jest';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_AUTH_MAX = '10000';
process.env.RATE_LIMIT_GENERAL_MAX = '10000';
process.env.RATE_LIMIT_LOGIN_MAX = '10000';
process.env.RATE_LIMIT_REGISTER_MAX = '10000';

const request = require('supertest');
const jwt = require('jsonwebtoken');

const mockDb = jest.requireMock('../db/schema');
const stellar = jest.requireMock('../utils/stellar');
// emailService destructures sendWithRetry on load, so add it before the app is required.
const mailer = jest.requireMock('../utils/mailer');
mailer.sendWithRetry = jest.fn();

beforeEach(() => {
  mockDb.query = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  stellar.createWalletFromMnemonic.mockReturnValue({ publicKey: 'GPUBKEY', secretKey: 'SSECRET', mnemonic: 'word '.repeat(12).trim() });
});

const app = require('../app');

const VALID_USER = {
  name: 'Alice Farmer',
  email: 'alice@farm.test',
  password: 'Secure1pass',
  role: 'farmer',
};

async function registerUser(data = VALID_USER) {
  return request(app).post('/api/auth/register').send(data);
}

describe('POST /api/auth/register', () => {
  it('returns 200 with token and user object on valid data', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 }) // INSERT user
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // INSERT refresh_token
    const res = await registerUser();
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
    expect(res.body.user).toMatchObject({
      name: VALID_USER.name,
      email: VALID_USER.email,
      role: VALID_USER.role,
    });
  });

  it('returns a valid JWT on success', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await registerUser();
    const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
    expect(decoded.id).toBeDefined();
    expect(decoded.role).toBe(VALID_USER.role);
  });

  it('returns a Stellar public key in the response', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await registerUser();
    expect(res.body.user.publicKey).toBe('GPUBKEY');
  });

  it('sets an HttpOnly refresh token cookie', async () => {
    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: 1 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await registerUser();
    const cookie = res.headers['set-cookie']?.[0] || '';
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).toMatch(/HttpOnly/i);
  });

  it('returns 409 on duplicate email', async () => {
    mockDb.query.mockRejectedValueOnce(
      Object.assign(new Error('UNIQUE constraint failed'), { code: '23505' })
    );
    const res = await registerUser();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already exists/i);
  });

  it('returns 400 when name is missing', async () => {
    const res = await registerUser({ ...VALID_USER, name: '' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when email is missing', async () => {
    const res = await registerUser({ ...VALID_USER, email: '' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when password is missing', async () => {
    const res = await registerUser({ ...VALID_USER, password: '' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid role', async () => {
    const res = await registerUser({ ...VALID_USER, role: 'admin' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/auth/login', () => {
  const bcrypt = require('bcryptjs');

  it('returns 200 with token on correct credentials', async () => {
    const hashed = await bcrypt.hash(VALID_USER.password, 12);
    mockDb.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            name: VALID_USER.name,
            email: VALID_USER.email,
            password: hashed,
            role: VALID_USER.role,
            stellar_public_key: 'GPUB',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: VALID_USER.email, password: VALID_USER.password });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });

  it('returns a valid JWT on login', async () => {
    const hashed = await bcrypt.hash(VALID_USER.password, 12);
    mockDb.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            name: VALID_USER.name,
            email: VALID_USER.email,
            password: hashed,
            role: VALID_USER.role,
            stellar_public_key: 'GPUB',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: VALID_USER.email, password: VALID_USER.password });
    const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
    expect(decoded.id).toBeDefined();
  });

  it('sets an HttpOnly refresh token cookie on login', async () => {
    const hashed = await bcrypt.hash(VALID_USER.password, 12);
    mockDb.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            name: VALID_USER.name,
            email: VALID_USER.email,
            password: hashed,
            role: VALID_USER.role,
            stellar_public_key: 'GPUB',
          },
        ],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: VALID_USER.email, password: VALID_USER.password });
    const cookie = res.headers['set-cookie']?.[0] || '';
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).toMatch(/HttpOnly/i);
  });

  it('returns 401 for wrong password', async () => {
    const hashed = await bcrypt.hash(VALID_USER.password, 12);
    mockDb.query.mockResolvedValueOnce({
      rows: [{ id: 1, password: hashed, role: VALID_USER.role }],
      rowCount: 1,
    });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: VALID_USER.email, password: 'WrongPass1' });
    expect(res.status).toBe(401);
  });

  it('returns 401 for unknown email', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@farm.test', password: VALID_USER.password });
    expect(res.status).toBe(401);
  });
});

describe('POST /api/auth/refresh', () => {
  const crypto = require('crypto');

  function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  it('returns 200 with new access token on valid refresh token', async () => {
    const rawToken = 'valid-refresh-token-abc123';
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    mockDb.query
      // /refresh: SELECT by token_hash
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 1, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam1', used: 0 }],
        rowCount: 1,
      })
      // rotateRefreshToken: SELECT by token_hash + user_id
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 1, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam1', used: 0 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // UPDATE used=1
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // INSERT new token
      .mockResolvedValueOnce({ rows: [{ id: 1, role: 'farmer' }], rowCount: 1 }); // SELECT user

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${rawToken}`]);

    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });

  it('returns 401 with token_reuse_detected when replaying an already-used token', async () => {
    const oldToken = 'already-used-token';
    const tokenHash = hashToken(oldToken);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    mockDb.query
      // /refresh: SELECT by token_hash — found but used=1
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 42, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam1', used: 1 }],
        rowCount: 1,
      })
      // rotateRefreshToken: SELECT by token_hash + user_id — same used=1 row
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 42, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam1', used: 1 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // DELETE family

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${oldToken}`]);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_reuse_detected');
    expect(res.body.error).toMatch(/reuse/i);
  });

  it('invalidates the entire token family on reuse detection', async () => {
    const oldToken = 'replayed-token';
    const tokenHash = hashToken(oldToken);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    mockDb.query
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 42, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam-xyz', used: 1 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 42, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam-xyz', used: 1 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // DELETE family

    await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${oldToken}`]);

    expect(mockDb.query).toHaveBeenCalledWith(
      expect.stringMatching(/DELETE FROM refresh_tokens WHERE user_id.*family_id/i),
      [42, 'fam-xyz']
    );
  });

  it('returns 401 when refresh token is expired', async () => {
    const rawToken = 'expired-token';
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() - 1000).toISOString();

    mockDb.query
      .mockResolvedValueOnce({
        rows: [{ id: 1, user_id: 1, token_hash: tokenHash, expires_at: expiresAt, family_id: 'fam1', used: 0 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // DELETE expired token

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', [`refreshToken=${rawToken}`]);

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/expired/i);
  });

  it('returns 401 when no refresh token cookie is provided', async () => {
    const res = await request(app).post('/api/auth/refresh');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/No refresh token/i);
  });
});

describe('POST /api/auth/logout', () => {
  it('returns 200 and clears the refreshToken cookie', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 1 }); // DELETE refresh_tokens

    const res = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', 'refreshToken=some-raw-token');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    // Express clearCookie sets Max-Age=0 or Expires in the past
    const cookie = res.headers['set-cookie']?.find((c) => c.startsWith('refreshToken=')) || '';
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it('deletes the hashed token from the database when a cookie is present', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    await request(app)
      .post('/api/auth/logout')
      .set('Cookie', 'refreshToken=tok-to-invalidate');

    expect(mockDb.query).toHaveBeenCalledWith(
      expect.stringMatching(/DELETE FROM refresh_tokens WHERE token_hash\s*=\s*\$1/i),
      expect.any(Array),
    );
  });

  it('returns 200 even with no cookie present and performs no DB write', async () => {
    const res = await request(app).post('/api/auth/logout');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  it('invalidates the token so a subsequent refresh attempt fails', async () => {
    const rawToken = 'token-that-gets-revoked';
    const crypto = require('crypto');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    // Logout: DELETE
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    await request(app)
      .post('/api/auth/logout')
      .set('Cookie', `refreshToken=${rawToken}`);

    // Subsequent refresh: token no longer in DB
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${rawToken}`);

    expect(res.status).toBe(401);
  });
});

describe('GET /api/auth/me', () => {
  it('returns the current user profile when the access token is valid', async () => {
    const token = jwt.sign({ id: 1, role: 'farmer' }, process.env.JWT_SECRET);

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ active: 1 }], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            name: VALID_USER.name,
            email: VALID_USER.email,
            role: VALID_USER.role,
            stellar_public_key: 'GPUBKEY',
            referral_code: 'REF123',
          },
        ],
        rowCount: 1,
      });

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 1,
      name: VALID_USER.name,
      email: VALID_USER.email,
      role: VALID_USER.role,
      publicKey: 'GPUBKEY',
      referralCode: 'REF123',
    });
  });

  it('returns 401 when no access token is provided', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/No token provided/i);
  });
});

describe('POST /api/auth/2fa/disable', () => {
  const bcrypt = require('bcryptjs');
  const crypto = require('crypto');
  const speakeasy = require('speakeasy');

  const SECRET = 'JBSWY3DPEHPK3PXP';
  const RECOVERY_CODE = 'A1B2C3D4';
  const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const passwordHash = bcrypt.hashSync(VALID_USER.password, 4);

  let state;

  // A small stateful fake, so tests assert on what ends up stored rather than
  // on the order in which queries happen to run.
  beforeEach(() => {
    state = {
      enabled: 1,
      backupCodes: JSON.stringify([sha256(RECOVERY_CODE)]),
      recoveryCodes: [{ hash: sha256(RECOVERY_CODE), used: false }],
      refreshHashes: [sha256('current-session'), sha256('other-session')],
      audit: [],
    };
    mockDb.query.mockImplementation(async (sql, params = []) => {
      const result = (rows, rowCount = rows.length) => ({ rows, rowCount });
      if (/^SELECT active/.test(sql)) return result([{ active: 1, banned_at: null }]);
      if (/^SELECT .* FROM users/.test(sql)) {
        return result([{ id: 1, email: VALID_USER.email, password: passwordHash }]);
      }
      if (/^SELECT .* FROM user_2fa_settings/.test(sql)) {
        return result([{ totp_secret: SECRET, backup_codes: state.backupCodes, enabled: state.enabled }]);
      }
      if (/^UPDATE two_factor_recovery_codes/.test(sql)) {
        const match = state.recoveryCodes.find((c) => c.hash === params[1] && !c.used);
        if (match) match.used = true;
        return result([], match ? 1 : 0);
      }
      if (/^SELECT .* FROM two_factor_recovery_codes/.test(sql)) {
        return result(state.recoveryCodes.filter((c) => c.hash === params[1]).map(() => ({ id: 1 })));
      }
      if (/^UPDATE user_2fa_settings SET backup_codes/.test(sql)) {
        if (state.backupCodes !== params[2]) return result([], 0);
        state.backupCodes = params[0];
        return result([], 1);
      }
      if (/^UPDATE user_2fa_settings SET enabled = 0/.test(sql)) {
        state.enabled = 0;
        return result([], 1);
      }
      if (/^DELETE FROM refresh_tokens/.test(sql)) {
        state.refreshHashes = state.refreshHashes.filter((h) => /token_hash !=/.test(sql) && h === params[1]);
        return result([], 1);
      }
      if (/^INSERT INTO admin_audit_log/.test(sql)) {
        state.audit.push({ actor: params[0], action: params[1], targetType: params[2], targetId: params[3] });
        return result([], 1);
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    mailer.sendWithRetry.mockResolvedValue(undefined);
    Object.assign(process.env, { SMTP_HOST: 'smtp.test', SMTP_USER: 'user', SMTP_PASS: 'pass' });
  });

  afterEach(() => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
  });

  const totp = () => speakeasy.totp({ secret: SECRET, encoding: 'base32' });
  const wrongTotp = () => {
    const valid = [-1, 0, 1].map((step) =>
      speakeasy.totp({ secret: SECRET, encoding: 'base32', time: Date.now() / 1000 + step * 30 })
    );
    return ['000000', '111111', '222222', '333333'].find((c) => !valid.includes(c));
  };

  function disable(body, cookie) {
    const token = jwt.sign({ id: 1, role: 'farmer' }, process.env.JWT_SECRET);
    const req = request(app).post('/api/auth/2fa/disable').set('Authorization', `Bearer ${token}`);
    if (cookie) req.set('Cookie', `refreshToken=${cookie}`);
    return req.send(body);
  }

  function expectNothingChanged() {
    expect(state.enabled).toBe(1);
    expect(state.refreshHashes).toHaveLength(2);
    expect(state.recoveryCodes[0].used).toBe(false);
    expect(state.audit).toHaveLength(0);
    expect(mailer.sendWithRetry).not.toHaveBeenCalled();
  }

  it('returns 401 when no code is sent', async () => {
    const res = await disable({ password: VALID_USER.password });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('invalid_2fa_code');
    expectNothingChanged();
  });

  it('returns 401 for a wrong code', async () => {
    const res = await disable({ code: wrongTotp(), password: VALID_USER.password });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('invalid_2fa_code');
    expectNothingChanged();
  });

  it.each([
    ['missing', undefined],
    ['wrong', 'WrongPass1'],
    ['non-string', { $ne: null }],
  ])('returns 401 for a %s password without consuming the recovery code', async (_label, password) => {
    const res = await disable({ code: RECOVERY_CODE, password });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('invalid_credentials');
    expectNothingChanged();
  });

  it('disables 2FA with a valid TOTP, keeps only the current session and writes an audit entry', async () => {
    const res = await disable({ code: totp(), password: VALID_USER.password }, 'current-session');
    expect(res.status).toBe(200);
    expect(state.enabled).toBe(0);
    expect(state.refreshHashes).toEqual([sha256('current-session')]);
    expect(state.audit).toEqual([{ actor: 1, action: '2fa_disabled', targetType: 'user', targetId: '1' }]);
  });

  it('notifies the user by email, and still succeeds when the email fails', async () => {
    mailer.sendWithRetry.mockRejectedValue(new Error('smtp down'));
    const res = await disable({ code: totp(), password: VALID_USER.password });
    expect(res.status).toBe(200);
    expect(mailer.sendWithRetry).toHaveBeenCalledWith(
      expect.objectContaining({ to: VALID_USER.email, subject: '2FA was disabled on your account' }),
      'two_factor_disabled'
    );
  });

  it('revokes every session when the request carries no refresh cookie', async () => {
    const res = await disable({ code: totp(), password: VALID_USER.password });
    expect(res.status).toBe(200);
    expect(state.refreshHashes).toEqual([]);
  });

  it('accepts a recovery code once', async () => {
    const res = await disable({ code: RECOVERY_CODE, password: VALID_USER.password });
    expect(res.status).toBe(200);
    expect(state.enabled).toBe(0);
    expect(state.recoveryCodes[0].used).toBe(true);

    // The JSON copy still lists the code; it must be refused all the same.
    state.enabled = 1;
    const replay = await disable({ code: RECOVERY_CODE, password: VALID_USER.password });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('invalid_2fa_code');
    expect(state.enabled).toBe(1);
  });

  it('accepts and consumes a recovery code stored only in the legacy JSON list', async () => {
    state.recoveryCodes = [];
    const res = await disable({ code: RECOVERY_CODE, password: VALID_USER.password });
    expect(res.status).toBe(200);
    expect(state.enabled).toBe(0);
    expect(JSON.parse(state.backupCodes)).toEqual([]);
  });

  it('returns 400 when 2FA is not enabled', async () => {
    state.enabled = 0;
    const res = await disable({ code: totp(), password: VALID_USER.password });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('2fa_not_enabled');
  });
});

// ---------------------------------------------------------------------------
// #804 — Email verification enforcement & resend rate limit
// ---------------------------------------------------------------------------
describe('#804 — requireEmailVerified on order creation', () => {
  const jwt = require('jsonwebtoken');
  const unverifiedToken = jwt.sign({ id: 3, role: 'buyer', email_verified_at: null }, process.env.JWT_SECRET);
  const verifiedToken   = jwt.sign({ id: 3, role: 'buyer', email_verified_at: '2024-01-01T00:00:00.000Z' }, process.env.JWT_SECRET);
  const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

  it('blocks unverified buyer from placing an order (403)', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${unverifiedToken}`)
      .set('X-Idempotency-Key', VALID_UUID)
      .send({ product_id: 10, quantity: 1 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('email_not_verified');
  });

  it('allows verified buyer to proceed past the middleware', async () => {
    // Verified user will pass requireEmailVerified and hit UUID check (key already passes)
    // then DB query — returning 404 for product is fine, proves middleware passed
    mockDb.query.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // address check skipped, product not found
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${verifiedToken}`)
      .set('X-Idempotency-Key', VALID_UUID)
      .send({ product_id: 999, quantity: 1 });
    // Not 403 — middleware passed
    expect(res.status).not.toBe(403);
  });
});

describe('#804 — resend-verification rate limit', () => {
  it('returns 429 after 3 requests within an hour', async () => {
    // The emailVerification router uses req.db (knex), not mockDb.query.
    // We test the limiter fires by checking the 4th call returns 429.
    // We need to mount the router directly since app mounts auth routes differently.
    const express = require('express');
    const emailVerRouter = require('../routes/emailVerification');
    const testApp = express();
    testApp.use(express.json());
    // Provide a stub req.db
    testApp.use((req, _res, next) => { req.db = () => ({ where: () => ({ first: async () => null }) }); next(); });
    testApp.use('/api/auth', emailVerRouter);

    const send = () => require('supertest')(testApp)
      .post('/api/auth/resend-verification')
      .send({ email: 'test@example.com' });

    await send(); await send(); await send();
    const fourth = await send();
    expect(fourth.status).toBe(429);
  });
});
