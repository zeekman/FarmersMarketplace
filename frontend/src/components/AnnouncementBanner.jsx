import React, { useEffect, useState } from 'react';
import { api } from '../api/client';
import { safeSessionStorage } from '../utils/safeStorage';
import SafeHtml from './SafeHtml';

const COLORS = {
  info:    { bg: '#dbeafe', border: '#93c5fd', color: '#1e40af' },
  warning: { bg: '#fef9c3', border: '#fde047', color: '#854d0e' },
  error:   { bg: '#fee2e2', border: '#fca5a5', color: '#991b1b' },
};

const STORAGE_KEY = 'dismissed_announcements';

function getDismissed() {
  const list = safeSessionStorage.getJSON(STORAGE_KEY, []);
  return Array.isArray(list) ? list : [];
}

function dismiss(id) {
  const list = getDismissed();
  if (!list.includes(id)) safeSessionStorage.setJSON(STORAGE_KEY, [...list, id]);
}

// Minimal markdown: bold (**text**), italic (*text*), links ([text](url)).
// Output is HTML that SafeHtml sanitizes before rendering.
function renderMarkdown(text) {
  const escaped = String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2">$1</a>');
}

export default function AnnouncementBanner() {
  const [items, setItems] = useState([]);

  useEffect(() => {
    api.getAnnouncements()
      .then(res => {
        const dismissed = getDismissed();
        setItems((res.data || []).filter(a => !dismissed.includes(a.id)));
      })
      .catch(() => {});
  }, []);

  if (!items.length) return null;

  return (
    <div role="region" aria-label="Announcements">
      {items.map(a => {
        const c = COLORS[a.type] || COLORS.info;
        return (
          <div key={a.id} style={{ background: c.bg, borderBottom: `2px solid ${c.border}`, color: c.color, padding: '10px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, fontSize: 14 }}>
            <span>{renderMarkdown(a.message)}</span>
            <button
              aria-label="Dismiss"
              onClick={() => { dismiss(a.id); setItems(prev => prev.filter(x => x.id !== a.id)); }}
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: c.color, lineHeight: 1, padding: '0 4px', flexShrink: 0 }}
            >×</button>
          </div>
        );
      })}
    </div>
  );
}
