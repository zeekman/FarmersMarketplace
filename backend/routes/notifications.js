const express = require('express');
const router = express.Router();
const db = require('../db');
const { notify } = require('../services/notificationDispatcher');
const {
  EVENT_TYPES,
  CHANNELS,
  isEventType,
  isChannel,
  isLockedEvent,
  DEFAULT_PREFERENCES_BY_ROLE,
} = require('../services/notificationEvents');

const auth = require('../middleware/auth');

function getRoleDefaults(role) {
  return DEFAULT_PREFERENCES_BY_ROLE[role] || DEFAULT_PREFERENCES_BY_ROLE.default;
}

async function ensureDefaults(userId, role) {
  const defaults = getRoleDefaults(role);
  const rows = [];
  for (const eventType of EVENT_TYPES) {
    for (const channel of CHANNELS) {
      const enabled = isLockedEvent(eventType) ? true : Boolean(defaults[eventType] && defaults[eventType][channel]);
      rows.push([userId, eventType, channel, enabled]);
    }
  }
  if (rows.length === 0) return;
  const placeholders = rows.map(() => '(?, ?, ?, ?)').join(', ');
  const flat = rows.flat();
  await db.query(
    `INSERT INTO notification_preferences (user_id, event_type, channel, enabled)
     VALUES ${placeholders}
     ON DUPLICATE KEY UPDATE enabled = VALUES(enabled)`,
    flat
  );
}

async function loadPreferences(userId, role) {
  await ensureDefaults(userId, role);
  const [rows] = await db.query(
    'SELECT event_type, channel, enabled FROM notification_preferences WHERE user_id = ?',
    [userId]
  );
  const prefs = {};
  for (const eventType of EVENT_TYPES) {
    prefs[eventType] = {};
    for (const channel of CHANNELS) {
      prefs[eventType][channel] = isLockedEvent(eventType) ? true : false;
    }
  }
  for (const row of rows) {
    if (!prefs[row.event_type]) continue;
    prefs[row.event_type][row.channel] = isLockedEvent(row.event_type) ? true : Boolean(row.enabled);
  }
  return prefs;
}

router.get('/preferences', auth, async (req, res) => {
  try {
    const prefs = await loadPreferences(req.user.id, req.user.role);
    res.json({ preferences: prefs, eventTypes: EVENT_TYPES, channels: CHANNELS });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load notification preferences' });
  }
});

router.put('/preferences', auth, async (req, res) => {
  try {
    const updates = req.body && req.body.preferences;
    if (!updates || typeof updates !== 'object') {
      return res.status(400).json({ error: 'preferences object is required' });
    }
    const entries = [];
    for (const [eventType, channels] of Object.entries(updates)) {
      if (!isEventType(eventType)) {
        return res.status(400).json({ error: `Unknown event type: ${eventType}` });
      }
      if (!channels || typeof channels !== 'object') continue;
      for (const [channel, enabled] of Object.entries(channels)) {
        if (!isChannel(channel)) {
          return res.status(400).json({ error: `Unknown channel: ${channel}` });
        }
        if (isLockedEvent(eventType)) {
          if (enabled === false) {
            return res.status(400).json({ error: `${eventType} cannot be disabled` });
          }
          continue;
        }
        entries.push([req.user.id, eventType, channel, enabled ? 1 : 0]);
      }
    }
    if (entries.length > 0) {
      const placeholders = entries.map(() => '(?, ?, ?, ?)').join(', ');
      await db.query(
        `INSERT INTO notification_preferences (user_id, event_type, channel, enabled)
         VALUES ${placeholders}
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled)`,
        entries.flat()
      );
    }
    const prefs = await loadPreferences(req.user.id, req.user.role);
    res.json({ preferences: prefs });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update notification preferences' });
  }
});

router.get('/unsubscribe', async (req, res) => {
  try {
    const { token, eventType, channel } = req.query;
    if (!token || !eventType || !channel) {
      return res.status(400).json({ error: 'token, eventType and channel are required' });
    }
    if (!isEventType(eventType) || !isChannel(channel)) {
      return res.status(400).json({ error: 'Invalid eventType or channel' });
    }
    if (isLockedEvent(eventType)) {
      return res.status(400).json({ error: `${eventType} cannot be disabled` });
    }
    const userId = verifyUnsubscribeToken(token);
    if (!userId) {
      return res.status(400).json({ error: 'Invalid or expired token' });
    }
    await db.query(
      `INSERT INTO notification_preferences (user_id, event_type, channel, enabled)
       VALUES (?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE enabled = 0`,
      [userId, eventType, channel]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to unsubscribe' });
  }
});

router.post('/test', auth, async (req, res) => {
  try {
    const { eventType = 'announcement', payload = {} } = req.body || {};
    if (!isEventType(eventType)) {
      return res.status(400).json({ error: `Unknown event type: ${eventType}` });
    }
    await notify(req.user.id, eventType, payload);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to dispatch notification' });
  }
});

module.exports = router;
