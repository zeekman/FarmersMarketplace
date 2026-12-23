const request = require('supertest');
const app = require('../server');
const db = require('../db/postgres');

jest.mock('../db/postgres');

const adminToken = 'test-admin-token';
const userToken = 'test-user-token';

const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('Admin user management (#1881)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/admin/users filters', () => {
    it('filters by role', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 1, role: 'farmer' }] });
      const res = await request(app)
        .get('/api/admin/users?role=farmer')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.users).toEqual([{ id: 1, role: 'farmer' }]);
      expect(db.query.mock.calls[0][0]).toMatch(/role/);
    });

    it('filters by status active', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 2, status: 'active' }] });
      const res = await request(app)
        .get('/api/admin/users?status=active')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/status/);
    });

    it('filters by status banned', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 3, status: 'banned' }] });
      const res = await request(app)
        .get('/api/admin/users?status=banned')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/banned/);
    });

    it('filters by status deactivated', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 4, status: 'deactivated' }] });
      const res = await request(app)
        .get('/api/admin/users?status=deactivated')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/deactivated/);
    });

    it('filters by status unverified', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 5, status: 'unverified' }] });
      const res = await request(app)
        .get('/api/admin/users?status=unverified')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/unverified/);
    });

    it('filters by created date range', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 6 }] });
      const res = await request(app)
        .get('/api/admin/users?created_from=2024-01-01&created_to=2024-12-31')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/created_at/);
    });

    it('filters by has_disputes', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 7 }] });
      const res = await request(app)
        .get('/api/admin/users?has_disputes=true')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/disputes/);
    });

    it('searches by email or name case-insensitively', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 8, email: 'Alice@Example.com' }] });
      const res = await request(app)
        .get('/api/admin/users?search=alice')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(db.query.mock.calls[0][0]).toMatch(/ILIKE/);
    });
  });

  describe('Ban reasons and appeal flow', () => {
    it('stores reason, banned_by, banned_at and expires_at when banning', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 9 }] });
      const res = await request(app)
        .post('/api/admin/users/9/ban')
        .set(auth(adminToken))
        .send({ reason: 'Fraud', expires_at: '2025-01-01T00:00:00Z' });
      expect(res.status).toBe(200);
      const [sql, params] = db.query.mock.calls[0];
      expect(sql).toMatch(/reason/);
      expect(sql).toMatch(/banned_by/);
      expect(sql).toMatch(/banned_at/);
      expect(sql).toMatch(/expires_at/);
      expect(params).toEqual(expect.arrayContaining(['Fraud']));
    });

    it('returns ban reason to banned users', async () => {
      db.query.mockResolvedValueOnce({
        rows: [{ id: 10, banned: true, ban_reason: 'Spam', ban_expires_at: null }],
      });
      const res = await request(app)
        .get('/api/products')
        .set(auth(userToken));
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Spam/);
    });

    it('allows a banned user to appeal once per ban', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 11, banned: true, ban_reason: 'Spam' }] });
      db.query.mockResolvedValueOnce({ rows: [] });
      db.query.mockResolvedValueOnce({ rows: [{ id: 1, user_id: 11, status: 'pending' }] });

      const first = await request(app)
        .post('/api/appeals')
        .set(auth(userToken))
        .send({ message: 'Please reconsider' });
      expect(first.status).toBe(201);

      db.query.mockResolvedValueOnce({ rows: [{ id: 11, banned: true, ban_reason: 'Spam' }] });
      db.query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
      const second = await request(app)
        .post('/api/appeals')
        .set(auth(userToken))
        .send({ message: 'Again' });
      expect(second.status).toBe(409);
    });

    it('lists appeals in the admin queue', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: 1, user_id: 11, status: 'pending' }] });
      const res = await request(app)
        .get('/api/admin/appeals')
        .set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.appeals).toHaveLength(1);
    });
  });

  describe('POST /api/admin/users/bulk', () => {
    const actions = ['ban', 'unban', 'verify_email', 'force_logout'];

    actions.forEach((action) => {
      it(`performs bulk ${action} and audit-logs per user`, async () => {
        db.query.mockResolvedValue({ rows: [{ id: 1 }, { id: 2 }] });
        const res = await request(app)
          .post('/api/admin/users/bulk')
          .set(auth(adminToken))
          .send({ action, user_ids: [1, 2], reason: 'Bulk reason' });
        expect(res.status).toBe(200);
        expect(res.body.results).toHaveLength(2);
        const auditCalls = db.query.mock.calls.filter(([sql]) => /audit/i.test(sql));
        expect(auditCalls.length).toBeGreaterThanOrEqual(2);
      });
    });

    it('rejects unknown bulk actions', async () => {
      const res = await request(app)
        .post('/api/admin/users/bulk')
        .set(auth(adminToken))
        .send({ action: 'delete_everything', user_ids: [1] });
      expect(res.status).toBe(400);
    });
  });

  describe('Banning a farmer', () => {
    it('hides products and pauses open auctions and flash sales but leaves escrows untouched', async () => {
      db.query.mockResolvedValue({ rows: [] });
      const res = await request(app)
        .post('/api/admin/users/12/ban')
        .set(auth(adminToken))
        .send({ reason: 'Policy violation' });
      expect(res.status).toBe(200);
      const sqls = db.query.mock.calls.map(([sql]) => sql);
      expect(sqls.some((s) => /products/i.test(s) && /hidden|active/i.test(s))).toBe(true);
      expect(sqls.some((s) => /auctions/i.test(s) && /paused/i.test(s))).toBe(true);
      expect(sqls.some((s) => /flash_sales/i.test(s) && /paused/i.test(s))).toBe(true);
      expect(sqls.some((s) => /escrow/i.test(s))).toBe(false);
    });
  });
});
