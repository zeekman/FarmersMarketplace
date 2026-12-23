'use strict';

/**
 * GDPR-style account deletion (#1868).
 *
 * Seeds a user across every table that holds personal data, runs the
 * anonymizeDeactivatedUsers job, and asserts that nothing identifying remains
 * while financial records (orders) are retained with pseudonymous IDs.
 */

const { anonymizeDeactivatedUsers } = require('../src/jobs/anonymizeDeactivatedUsers');

const USER_ID = 'user-1868';
const EMAIL = 'gdpr.user@example.com';
const NAME = 'Gdpr User';
const PHONE = '+15555550123';
const ADDRESS_LINE = '123 Personal Street';
const MESSAGE_BODY = 'My private message body';
const REVIEW_BODY = 'My private review body';
const PUSH_ENDPOINT = 'https://push.example.com/subscription/abc123';
const UPLOAD_KEY = 'uploads/user-1868/avatar.png';

function createFakeDb() {
  const tables = {
    users: [
      {
        id: USER_ID,
        name: NAME,
        email: EMAIL,
        phone: PHONE,
        deactivatedAt: new Date('2024-01-01T00:00:00Z'),
      },
    ],
    addresses: [
      { id: 'addr-1', userId: USER_ID, line1: ADDRESS_LINE, city: 'Springfield' },
    ],
    messages: [
      { id: 'msg-1', senderId: USER_ID, recipientId: 'other-user', body: MESSAGE_BODY },
    ],
    reviews: [
      { id: 'rev-1', userId: USER_ID, authorName: NAME, body: REVIEW_BODY },
    ],
    pushSubscriptions: [
      { id: 'push-1', userId: USER_ID, endpoint: PUSH_ENDPOINT },
    ],
    notificationHistory: [
      { id: 'notif-1', userId: USER_ID, email: EMAIL, payload: { to: EMAIL } },
    ],
    auditLogs: [
      { id: 'audit-1', userId: USER_ID, actorEmail: EMAIL, action: 'login' },
    ],
    uploads: [
      { id: 'upload-1', userId: USER_ID, key: UPLOAD_KEY, filename: 'avatar.png' },
    ],
    orders: [
      { id: 'order-1', userId: USER_ID, total: 4200, status: 'completed' },
    ],
  };

  const deleted = [];

  const db = {
    tables,
    deleted,
    async findDeactivatedUsers() {
      return tables.users.filter((u) => u.deactivatedAt);
    },
    async deleteAddressesByUserId(userId) {
      tables.addresses = tables.addresses.filter((a) => a.userId !== userId);
      deleted.push('addresses');
    },
    async deletePushSubscriptionsByUserId(userId) {
      tables.pushSubscriptions = tables.pushSubscriptions.filter((p) => p.userId !== userId);
      deleted.push('pushSubscriptions');
    },
    async deleteUploadsByUserId(userId) {
      const removed = tables.uploads.filter((u) => u.userId === userId);
      tables.uploads = tables.uploads.filter((u) => u.userId !== userId);
      deleted.push('uploads');
      return removed;
    },
    async anonymizeUser(userId) {
      const user = tables.users.find((u) => u.id === userId);
      if (user) {
        user.name = null;
        user.email = null;
        user.phone = null;
      }
    },
    async anonymizeMessagesByUserId(userId) {
      tables.messages.forEach((m) => {
        if (m.senderId === userId || m.recipientId === userId) {
          m.body = null;
        }
      });
    },
    async anonymizeReviewsByUserId(userId) {
      tables.reviews.forEach((r) => {
        if (r.userId === userId) {
          r.authorName = null;
          r.body = null;
        }
      });
    },
    async anonymizeNotificationHistoryByUserId(userId) {
      tables.notificationHistory.forEach((n) => {
        if (n.userId === userId) {
          n.email = null;
          n.payload = null;
        }
      });
    },
    async anonymizeAuditLogsByUserId(userId) {
      tables.auditLogs.forEach((l) => {
        if (l.userId === userId) {
          l.actorEmail = null;
        }
      });
    },
    async pseudonymizeOrdersByUserId(userId) {
      tables.orders.forEach((o) => {
        if (o.userId === userId) {
          o.userId = `pseudonymous:${userId}`;
        }
      });
    },
  };

  return db;
}

function createFakeObjectStorage() {
  const objects = new Map([[UPLOAD_KEY, Buffer.from('avatar-bytes')]]);
  return {
    objects,
    async deleteObject(key) {
      objects.delete(key);
    },
  };
}

function createFakeMailer() {
  const sent = [];
  return {
    sent,
    async sendDeletionConfirmation(to) {
      sent.push(to);
    },
  };
}

function createFakeStellar() {
  return {
    async getBalance() {
      return { balance: '0', minimumReserve: '1' };
    },
  };
}

function collectStrings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectStrings(v, out));
  } else if (typeof value === 'object') {
    Object.values(value).forEach((v) => collectStrings(v, out));
  }
  return out;
}

describe('anonymizeDeactivatedUsers (#1868)', () => {
  it('removes all identifying data and retains orders with pseudonymous IDs', async () => {
    const db = createFakeDb();
    const storage = createFakeObjectStorage();
    const mailer = createFakeMailer();
    const stellar = createFakeStellar();

    await anonymizeDeactivatedUsers({ db, storage, mailer, stellar });

    // Deletion confirmation email is sent before anonymization.
    expect(mailer.sent).toContain(EMAIL);

    // Addresses, push subscriptions and uploads (including object storage) are deleted.
    expect(db.tables.addresses).toHaveLength(0);
    expect(db.tables.pushSubscriptions).toHaveLength(0);
    expect(db.tables.uploads).toHaveLength(0);
    expect(storage.objects.has(UPLOAD_KEY)).toBe(false);

    // Orders are retained with pseudonymous IDs.
    expect(db.tables.orders).toHaveLength(1);
    expect(db.tables.orders[0].userId).toBe(`pseudonymous:${USER_ID}`);

    // Nothing identifying remains anywhere in the database.
    const allStrings = collectStrings(db.tables);
    expect(allStrings).not.toContain(EMAIL);
    expect(allStrings).not.toContain(NAME);
    expect(allStrings).not.toContain(PHONE);
    expect(allStrings).not.toContain(ADDRESS_LINE);
    expect(allStrings).not.toContain(MESSAGE_BODY);
    expect(allStrings).not.toContain(REVIEW_BODY);
    expect(allStrings).not.toContain(PUSH_ENDPOINT);
  });
});
