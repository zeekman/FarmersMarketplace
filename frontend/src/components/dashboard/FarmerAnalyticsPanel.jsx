import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api/client';
import { useStepUp } from '../../hooks/useStepUp';
import { deltaFraction, presetRange, previousRange } from '../../utils/analyticsRange';
import { getErrorMessage } from '../../utils/errorMessages';

/**
 * FarmerAnalyticsPanel — analytics tab for farmers (FE-29, #1908).
 *
 * Date-range picker with presets, optional comparison with the previous period,
 * KPI tiles and charts. Every chart has a data table alternative. Data comes from
 * GET /api/analytics/farmer/range; the CSV from the streaming sales export.
 */

// recharts is heavy: only fetch it once there is something to draw.
const TimeSeriesChart = lazy(() => import('./AnalyticsCharts').then((m) => ({ default: m.TimeSeriesChart })));
const TopProductsChart = lazy(() => import('./AnalyticsCharts').then((m) => ({ default: m.TopProductsChart })));

const PRESETS = [7, 30, 90, 'ytd', 'custom'];

const fmtXlm = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })} XLM`;
const fmtPct = (n) => (n == null ? '—' : `${(n * 100).toFixed(1)}%`);
const fmtUsd = (n) => Number(n || 0).toFixed(2);

const s = {
  card: { background: '#fff', borderRadius: 12, padding: 24, boxShadow: '0 1px 8px #0001', marginTop: 24 },
  h2: { fontSize: 18, fontWeight: 700, color: '#2d6a4f', margin: 0 },
  presetBtn: (active) => ({
    border: '1px solid #2d6a4f', borderRadius: 8, padding: '6px 12px', cursor: 'pointer', minHeight: 36,
    background: active ? '#2d6a4f' : '#fff', color: active ? '#fff' : '#2d6a4f', fontWeight: 600,
  }),
  tiles: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginTop: 16 },
  tile: { background: '#f1f8f4', borderRadius: 10, padding: 14 },
  tileLabel: { fontSize: 12, color: '#555' },
  tileValue: { fontSize: 20, fontWeight: 700, color: '#1b4332' },
  section: { marginTop: 24 },
  smallBtn: { border: '1px solid #ccc', background: '#fff', borderRadius: 6, padding: '4px 10px', cursor: 'pointer', fontSize: 12 },
  table: { width: '100%', fontSize: 12, borderCollapse: 'collapse', marginTop: 8 },
};

function ChartSection({ title, columns, rows, children }) {
  const { t } = useTranslation();
  const [showTable, setShowTable] = useState(false);
  return (
    <section style={s.section} aria-label={title}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ fontSize: 15, margin: 0 }}>{title}</h3>
        <button type="button" style={s.smallBtn} onClick={() => setShowTable((v) => !v)}>
          {t(showTable ? 'analytics.showChart' : 'analytics.showTable')}
        </button>
      </div>
      {!showTable && (
        // The table below stays available to screen readers, so the SVG is hidden from them.
        <div aria-hidden="true">
          <Suspense fallback={<div style={{ height: 220 }} />}>{children}</Suspense>
        </div>
      )}
      <div className={showTable ? undefined : 'sr-only'} style={showTable ? { overflowX: 'auto' } : undefined}>
        <table style={s.table}>
          <caption className="sr-only">{title}</caption>
          <thead>
            <tr>{columns.map((c) => <th key={c.key} scope="col" style={{ textAlign: 'start', borderBottom: '1px solid #ddd', padding: 4 }}>{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.day ?? r.name}>
                {columns.map((c) => <td key={c.key} style={{ padding: 4, borderBottom: '1px solid #f0f0f0' }}>{c.format ? c.format(r[c.key]) : r[c.key]}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Tile({ label, value, note, current, previous, comparing }) {
  const { t } = useTranslation();
  const delta = deltaFraction(current, previous);
  const sign = delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '';
  return (
    <div style={s.tile}>
      <div style={s.tileLabel}>{label}</div>
      <div style={s.tileValue}>{value}</div>
      {note && <div style={{ fontSize: 11, color: '#666' }}>{note}</div>}
      {comparing && (
        <div style={{ fontSize: 12, color: delta < 0 ? '#b42318' : '#1b4332' }}>
          {delta == null ? t('analytics.noBaseline') : t('analytics.vsPrevious', { delta: `${sign}${fmtPct(delta)}` })}
        </div>
      )}
    </div>
  );
}

export default function FarmerAnalyticsPanel() {
  const { t } = useTranslation();
  const { withStepUp, stepUpDialog } = useStepUp();
  const [preset, setPreset] = useState(30);
  const [range, setRange] = useState(() => presetRange(30));
  const [compare, setCompare] = useState(false);
  const [data, setData] = useState(null);
  const [previous, setPrevious] = useState(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!range.from || !range.to || range.from > range.to) return undefined;
    let cancelled = false;
    const prev = previousRange(range);
    setLoading(true);
    setError('');
    Promise.all([
      api.getAnalyticsRange(range.from, range.to),
      compare ? api.getAnalyticsRange(prev.from, prev.to) : null,
    ])
      .then(([current, before]) => {
        if (cancelled) return;
        setData(current?.data ?? null);
        setPrevious(before?.data ?? null);
      })
      .catch((e) => { if (!cancelled) setError(getErrorMessage(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [range, compare]);

  function choosePreset(p) {
    setPreset(p);
    if (p !== 'custom') setRange(presetRange(p));
  }

  async function handleExport() {
    setExporting(true);
    setError('');
    try {
      await withStepUp((code) => api.exportSales(range, code));
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setExporting(false);
    }
  }

  const series = data?.series ?? [];
  const top = data?.top_products ?? [];
  const k = data?.kpis ?? {};
  const pk = previous?.kpis ?? {};
  const comparing = compare && previous != null;
  const isEmpty = !loading && data && !k.orders && !k.views && top.length === 0;
  const day = { key: 'day', label: t('analytics.date') };
  const revenue = { key: 'revenue', label: t('analytics.revenueXlm'), format: (v) => Number(v).toFixed(2) };
  const orders = { key: 'orders', label: t('analytics.orders') };
  const views = { key: 'views', label: t('analytics.views') };

  return (
    <div style={s.card} role="region" aria-labelledby="farmer-analytics-title">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <h2 id="farmer-analytics-title" style={s.h2}>📊 {t('analytics.title')}</h2>
        <div role="group" aria-label={t('analytics.dateRange')} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {PRESETS.map((p) => (
            <button key={p} type="button" style={s.presetBtn(preset === p)} aria-pressed={preset === p} onClick={() => choosePreset(p)}>
              {typeof p === 'number' ? t('analytics.days', { n: p }) : t(`analytics.${p}`)}
            </button>
          ))}
          {preset === 'custom' && (
            <>
              <label style={{ fontSize: 12 }}>
                {t('analytics.from')}{' '}
                <input type="date" value={range.from} max={range.to} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
              </label>
              <label style={{ fontSize: 12 }}>
                {t('analytics.to')}{' '}
                <input type="date" value={range.to} min={range.from} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
              </label>
            </>
          )}
          <label style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
            {t('analytics.compare')}
          </label>
          <button type="button" style={{ ...s.smallBtn, minHeight: 36 }} onClick={handleExport} disabled={exporting}>
            {t(exporting ? 'analytics.exporting' : 'analytics.exportSales')}
          </button>
        </div>
      </div>

      {error && <div role="alert" style={{ color: '#c62828', marginTop: 12 }}>{error}</div>}
      {loading && <div role="status" style={{ marginTop: 12, color: '#666' }}>{t('analytics.loading')}</div>}

      {isEmpty && (
        <div style={{ marginTop: 24, textAlign: 'center', color: '#555' }} data-testid="analytics-empty">
          <div style={{ fontSize: 32 }} aria-hidden="true">🌱</div>
          <div style={{ fontWeight: 600 }}>{t('analytics.emptyTitle')}</div>
          <div style={{ fontSize: 13 }}>{t('analytics.emptyDesc')}</div>
        </div>
      )}

      {!loading && data && !isEmpty && (
        <>
          <div style={s.tiles}>
            <Tile
              label={t('analytics.revenue')}
              value={fmtXlm(k.revenue)}
              note={k.revenue_usd != null && t('analytics.atSale', { amount: fmtUsd(k.revenue_usd) })}
              current={k.revenue}
              previous={pk.revenue}
              comparing={comparing}
            />
            <Tile label={t('analytics.orders')} value={k.orders} current={k.orders} previous={pk.orders} comparing={comparing} />
            <Tile label={t('analytics.averageOrder')} value={fmtXlm(k.average_order_value)} current={k.average_order_value} previous={pk.average_order_value} comparing={comparing} />
            <Tile label={t('analytics.conversion')} value={fmtPct(k.conversion_rate)} current={k.conversion_rate} previous={pk.conversion_rate} comparing={comparing} />
            <Tile label={t('analytics.repeatBuyers')} value={fmtPct(k.repeat_buyer_rate)} current={k.repeat_buyer_rate} previous={pk.repeat_buyer_rate} comparing={comparing} />
          </div>

          <ChartSection
            title={t('analytics.revenueOverTime')}
            columns={[day, revenue, { key: 'revenue_usd', label: t('analytics.revenueUsd'), format: fmtUsd }]}
            rows={series}
          >
            <TimeSeriesChart
              data={series}
              lines={[{ ...revenue, color: '#2d6a4f', format: (v, row) => `${fmtXlm(v)} (≈ $${fmtUsd(row.revenue_usd)})` }]}
            />
          </ChartSection>

          <ChartSection title={t('analytics.ordersOverTime')} columns={[day, orders]} rows={series}>
            <TimeSeriesChart data={series} lines={[{ ...orders, color: '#b45309' }]} />
          </ChartSection>

          <ChartSection title={t('analytics.topProducts')} columns={[{ key: 'name', label: t('analytics.product') }, revenue, orders]} rows={top}>
            {top.length
              ? <TopProductsChart data={top} label={t('analytics.revenueXlm')} />
              : <div style={{ fontSize: 12, color: '#666' }}>{t('analytics.noPaidOrders')}</div>}
          </ChartSection>

          <ChartSection title={t('analytics.viewsVsOrders')} columns={[day, views, orders]} rows={series}>
            <TimeSeriesChart
              data={series}
              lines={[{ ...views, color: '#1d4ed8' }, { ...orders, color: '#b45309', dashed: true }]}
            />
          </ChartSection>
        </>
      )}
      {stepUpDialog}
    </div>
  );
}
