import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import api from '../api/client';

// Buyer-facing seasonal availability calendar (#1921).
// Reads the existing /products/:id/calendar endpoint (expanded ranges per month)
// and renders an accessible ARIA grid with keyboard navigation plus a mobile list.

function toISODate(d) {
  return d.toISOString().slice(0, 10);
}

function monthKey(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// First day of week per locale: ar (Saturday), sw (Monday), en-US (Sunday).
function firstDayOfWeek(locale) {
  const lang = (locale || 'en-US').split('-')[0].toLowerCase();
  if (lang === 'ar') return 6; // Saturday
  if (lang === 'sw') return 1; // Monday
  return 0; // Sunday
}

function buildMonthGrid(year, month, firstDay) {
  const first = new Date(Date.UTC(year, month, 1));
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const lead = (first.getUTCDay() - firstDay + 7) % 7;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(Date.UTC(year, month, d)));
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

export default function Calendar() {
  const { t, i18n } = useTranslation();
  const locale = i18n?.language || 'en-US';
  const firstDay = firstDayOfWeek(locale);

  const [cursor, setCursor] = useState(() => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  });
  const [products, setProducts] = useState([]);
  const [rangesByProduct, setRangesByProduct] = useState({});
  const [focusDate, setFocusDate] = useState(null);
  const [status, setStatus] = useState('');

  const year = cursor.getUTCFullYear();
  const month = cursor.getUTCMonth();
  const monthStr = monthKey(cursor);

  useEffect(() => {
    let cancelled = false;
    api
      .getProducts?.({ limit: 100 })
      .then((res) => {
        if (cancelled) return;
        const list = res?.data?.products ?? res?.data ?? [];
        setProducts(Array.isArray(list) ? list : []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const next = {};
      for (const p of products) {
        try {
          const res = await api.getCalendar(p.id, monthStr);
          next[p.id] = res?.data ?? [];
        } catch {
          next[p.id] = [];
        }
      }
      if (!cancelled) setRangesByProduct(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [products, monthStr]);

  const cells = useMemo(() => buildMonthGrid(year, month, firstDay), [year, month, firstDay]);

  const availabilityByDate = useMemo(() => {
    const map = {};
    for (const p of products) {
      for (const r of rangesByProduct[p.id] ?? []) {
        const start = new Date(r.from + 'T00:00:00Z');
        const end = new Date(r.until + 'T00:00:00Z');
        for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
          const key = toISODate(d);
          (map[key] ||= []).push(p);
        }
      }
    }
    return map;
  }, [products, rangesByProduct]);

  const weekdayLabels = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    const base = Date.UTC(2024, 0, 7); // a Sunday
    return Array.from({ length: 7 }, (_, i) =>
      fmt.format(new Date(base + ((firstDay + i) % 7) * 86400000))
    );
  }, [locale, firstDay]);

  const dayLabel = (d) =>
    new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d);

  const monthLabel = new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(cursor);

  function moveMonth(delta) {
    setCursor(new Date(Date.UTC(year, month + delta, 1)));
  }

  function onGridKeyDown(e) {
    const idx = cells.findIndex((c) => c && toISODate(c) === focusDate);
    if (idx < 0) return;
    let next = idx;
    if (e.key === 'ArrowRight') next = idx + 1;
    else if (e.key === 'ArrowLeft') next = idx - 1;
    else if (e.key === 'ArrowDown') next = idx + 7;
    else if (e.key === 'ArrowUp') next = idx - 7;
    else if (e.key === 'Home') next = idx - (idx % 7);
    else if (e.key === 'End') next = idx - (idx % 7) + 6;
    else return;
    e.preventDefault();
    if (next < 0 || next >= cells.length) return;
    const target = cells[next];
    if (target) setFocusDate(toISODate(target));
  }

  async function notifyMe(product) {
    try {
      await api.request?.(`/products/${product.id}/alert`, { method: 'POST' });
      setStatus(t('calendar.notifySuccess', { name: product.name }));
    } catch {
      setStatus(t('calendar.notifyError', { name: product.name }));
    }
  }

  const todayISO = toISODate(new Date());

  return (
    <main className="calendar-page" aria-labelledby="calendar-heading">
      <h1 id="calendar-heading">{t('calendar.title', 'Seasonal availability')}</h1>

      <div className="calendar-controls">
        <button type="button" onClick={() => moveMonth(-1)} aria-label={t('calendar.prevMonth', 'Previous month')}>
          ‹
        </button>
        <h2 aria-live="polite">{monthLabel}</h2>
        <button type="button" onClick={() => moveMonth(1)} aria-label={t('calendar.nextMonth', 'Next month')}>
          ›
        </button>
      </div>

      <div className="calendar-grid" role="grid" aria-label={monthLabel} onKeyDown={onGridKeyDown}>
        <div role="row" className="calendar-row">
          {weekdayLabels.map((w) => (
            <div key={w} role="columnheader" className="calendar-cell calendar-head">
              {w}
            </div>
          ))}
        </div>
        {Array.from({ length: cells.length / 7 }, (_, row) => (
          <div role="row" className="calendar-row" key={row}>
            {cells.slice(row * 7, row * 7 + 7).map((d, i) => {
              if (!d) return <div key={i} role="gridcell" className="calendar-cell calendar-empty" />;
              const iso = toISODate(d);
              const items = availabilityByDate[iso] ?? [];
              return (
                <div
                  key={iso}
                  role="gridcell"
                  tabIndex={focusDate === iso || (!focusDate && iso === todayISO) ? 0 : -1}
                  aria-selected={focusDate === iso}
                  aria-label={`${dayLabel(d)}${items.length ? `, ${items.length}` : ''}`}
                  className="calendar-cell"
                  onFocus={() => setFocusDate(iso)}
                >
                  <span className="calendar-day">{d.getUTCDate()}</span>
                  {items.map((p) => (
                    <div key={p.id} className="calendar-item">
                      <span className="calendar-farm">{p.farm_name || p.farmer_name || ''}</span>
                      <span className="calendar-price">
                        {p.price != null ? `${p.price}` : ''}
                      </span>
                      <button type="button" onClick={() => notifyMe(p)}>
                        {t('calendar.notifyMe', 'Notify me')}
                      </button>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <ul className="calendar-list" aria-label={t('calendar.listLabel', 'Upcoming availability')}>
        {Object.keys(availabilityByDate)
          .sort()
          .flatMap((iso) =>
            availabilityByDate[iso].map((p) => (
              <li key={`${iso}-${p.id}`}>
                <strong>{dayLabel(new Date(iso + 'T00:00:00Z'))}</strong> — {p.name}
                {p.farm_name ? ` · ${p.farm_name}` : ''}
                {p.price != null ? ` · ${p.price}` : ''}
                <button type="button" onClick={() => notifyMe(p)}>
                  {t('calendar.notifyMe', 'Notify me')}
                </button>
              </li>
            ))
          )}
      </ul>

      {status && (
        <p role="status" className="calendar-status">
          {status}
        </p>
      )}
    </main>
  );
}
