import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Helmet } from 'react-helmet-async';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, newIdempotencyKey } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { SkeletonOrderRow } from '../components/SkeletonLoaders';
import Pagination from '../components/Pagination';
import { normalizePage } from '../hooks/usePaginatedQuery';
import { useNetwork } from '../context/NetworkContext';
import OrderStatusTimeline, { TxHashLink, settlementLabel } from '../components/orders/OrderStatusTimeline';
import CarbonOffsetBadge from '../components/CarbonOffsetBadge';
import { useModalA11y } from '../hooks/useModalA11y';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import OpenDisputeModal from '../components/disputes/OpenDisputeModal';
import DisputeDetail from '../components/disputes/DisputeDetail';
import EscrowCountdown from '../components/orders/EscrowCountdown';

import { getErrorMessage } from '../utils/errorMessages';
// Poll orders stuck in `confirming` until confirmPayments settles them (#1501).
export const CONFIRMING_POLL_MS = 5000;
export const CONFIRMING_POLL_MAX_MS = 2 * 60 * 1000;

const ALL_STATUSES = [
  'pending',
  'confirming',
  'paid',
  'processing',
  'shipped',
  'delivered',
  'disputed',
  'cancelled',
  'refunded',
  'failed',
];
const FILTER_TABS = ['all', ...ALL_STATUSES];

const STATUS_STYLE = {
  paid: { bg: '#d8f3dc', color: '#2d6a4f' },
  pending: { bg: '#fff3cd', color: '#856404' },
  confirming: { bg: '#fff3cd', color: '#856404' },
  returned: { bg: '#e8d5f5', color: '#6a0dad' },
  processing: { bg: '#cce5ff', color: '#004085' },
  shipped: { bg: '#d1ecf1', color: '#0c5460' },
  delivered: { bg: '#d4edda', color: '#155724' },
  failed: { bg: '#fee', color: '#c0392b' },
  disputed: { bg: '#ffe4cc', color: '#a04000' },
  cancelled: { bg: '#f0f0f0', color: '#555' },
  refunded: { bg: '#e8d5f5', color: '#6a0dad' },
};

const STATUS_ICON = {
  pending: '⏳',
  confirming: '🔄',
  returned: '📤',
  paid: '✅',
  processing: '⚙️',
  shipped: '🚚',
  delivered: '📦',
  failed: '❌',
  disputed: '⚠️',
  cancelled: '🚫',
  refunded: '↩️',
};

const s = {
  page: { maxWidth: 900, margin: '0 auto', padding: 24 },
  title: { fontSize: 24, fontWeight: 700, color: '#2d6a4f', marginBottom: 4 },
  sub: { color: '#888', fontSize: 14, marginBottom: 24 },
  stats: { display: 'flex', gap: 16, marginBottom: 28, flexWrap: 'wrap' },
  statCard: {
    flex: '1 1 140px',
    background: '#fff',
    borderRadius: 12,
    padding: '16px 20px',
    boxShadow: '0 1px 8px #0001',
    textAlign: 'center',
  },
  statNum: { fontSize: 28, fontWeight: 700, color: '#2d6a4f' },
  statLabel: { fontSize: 12, color: '#888', marginTop: 4 },
  tabs: { display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' },
  tab: {
    padding: '7px 18px',
    borderRadius: 20,
    border: '1px solid #ddd',
    cursor: 'pointer',
    fontSize: 13,
    fontWeight: 600,
    background: '#f5f5f5',
    color: '#555',
    transition: 'all 0.15s',
  },
  tabActive: { background: '#2d6a4f', color: '#fff', border: '1px solid #2d6a4f' },
  card: { background: '#fff', borderRadius: 12, boxShadow: '0 1px 8px #0001', overflow: 'hidden' },
  row: {
    display: 'grid',
    gridTemplateColumns: '1fr auto',
    gap: 12,
    padding: '16px 20px',
    borderBottom: '1px solid #f0f0f0',
    alignItems: 'start',
  },
  name: { fontWeight: 600, fontSize: 15, marginBottom: 4, color: '#222' },
  meta: { fontSize: 13, color: '#666', marginBottom: 2 },
  address: { fontSize: 12, color: '#888', marginTop: 4, fontStyle: 'italic' },
  hash: {
    fontSize: 11,
    color: '#aaa',
    fontFamily: 'monospace',
    marginTop: 6,
    wordBreak: 'break-all',
  },
  badge: {
    fontSize: 12,
    padding: '4px 12px',
    borderRadius: 20,
    fontWeight: 600,
    whiteSpace: 'nowrap',
  },
  empty: { padding: '48px 20px', textAlign: 'center', color: '#aaa', fontSize: 15 },
  right: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 },
  price: { fontWeight: 700, fontSize: 16, color: '#2d6a4f' },
  filters: { display: 'flex', gap: 12, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' },
  filterLabel: { fontSize: 13, color: '#555', whiteSpace: 'nowrap' },
  dateInput: {
    padding: '6px 10px',
    border: '1px solid #ddd',
    borderRadius: 8,
    fontSize: 13,
    color: '#333',
  },
  sortSelect: {
    padding: '6px 10px',
    border: '1px solid #ddd',
    borderRadius: 8,
    fontSize: 13,
    color: '#333',
    background: '#fff',
    cursor: 'pointer',
  },
  clearBtn: {
    fontSize: 12,
    padding: '5px 12px',
    borderRadius: 8,
    border: '1px solid #ddd',
    cursor: 'pointer',
    background: '#f5f5f5',
    color: '#555',
    fontWeight: 600,
  },
};

function StatusTimeline({ status }) {
  if (status === 'failed')
    return <div style={{ fontSize: 12, color: '#c0392b', marginTop: 8 }}>❌ Order failed</div>;
  const currentIdx = TIMELINE_STEPS.indexOf(status);
  return (
    <div style={s.timeline}>
      {TIMELINE_STEPS.map((step, i) => {
        const done = i <= currentIdx;
        return (
          <React.Fragment key={step}>
            <div style={s.step}>
              <div style={{ ...s.stepDot, background: done ? '#2d6a4f' : '#ddd' }} />
              <span style={{ color: done ? '#2d6a4f' : '#bbb', fontWeight: done ? 600 : 400 }}>
                {STATUS_ICON[step]} {step}
              </span>
            </div>
            {i < TIMELINE_STEPS.length - 1 && (
              <div style={{ ...s.stepLine, background: i < currentIdx ? '#2d6a4f' : '#eee' }} />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

const ORDERS_PAGE_SIZE = 20;

export default function Orders() {
  const { t } = useTranslation();
  const { explorerUrl } = useNetwork();
  const [allOrders, setAllOrders] = useState([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = FILTER_TABS.includes(searchParams.get('status'))
    ? searchParams.get('status')
    : 'all';
  const dateFrom = searchParams.get('date_from') || '';
  const dateTo = searchParams.get('date_to') || '';
  const sortBy = searchParams.get('sort') || 'newest';
  // FE-21: page number lives in the URL (?page=3); filter changes reset it.
  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const [total, setTotal] = useState(0);

  const setPage = (next) => {
    const p = new URLSearchParams(searchParams);
    if (next <= 1) p.delete('page'); else p.set('page', String(next));
    setSearchParams(p);
    window.scrollTo?.(0, 0);
  };

  const setActiveTab = (tab) => {
    const p = {};
    if (tab !== 'all') p.status = tab;
    if (dateFrom) p.date_from = dateFrom;
    if (dateTo) p.date_to = dateTo;
    if (sortBy !== 'newest') p.sort = sortBy;
    setSearchParams(p, { replace: true });
  };

  function setFilterParam(key, value) {
    const p = {};
    if (activeTab !== 'all') p.status = activeTab;
    if (dateFrom) p.date_from = dateFrom;
    if (dateTo) p.date_to = dateTo;
    if (sortBy !== 'newest') p.sort = sortBy;
    if (value) p[key] = value;
    else delete p[key];
    setSearchParams(p, { replace: true });
  }
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [hovered, setHovered] = useState(null);
  const { user } = useAuth();
  const [claimingId, setClaimingId] = useState(null);
  const [claimError, setClaimError] = useState({});
  const [refundingId, setRefundingId] = useState(null);
  const [refundError, setRefundError] = useState({});
  const [downloadingReceipt, setDownloadingReceipt] = useState(null);
  const [bundleOrders, setBundleOrders] = useState([]);
  const [returnModal, setReturnModal] = useState(null); // orderId
  const [returnReason, setReturnReason] = useState('');
  const [returnLoading, setReturnLoading] = useState(false);
  const [returnMsg, setReturnMsg] = useState({});
  const [sseError, setSseError] = useState(false);
  const esRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const retriedRef = useRef(false);
  const [exporting, setExporting] = useState(null);
  const [exportError, setExportError] = useState(null);
  const [receiptError, setReceiptError] = useState({});
  const [retryingId, setRetryingId] = useState(null);
  const [retryMsg, setRetryMsg] = useState({});
  const returnDialogRef = useModalA11y(returnModal != null, () => setReturnModal(null));
  const [disputeTarget, setDisputeTarget] = useState(null); // order being disputed
  const [disputeViewId, setDisputeViewId] = useState(null); // order id whose dispute is shown
  const claimAttempt = useIdempotencyKey();
  const returnAttempt = useIdempotencyKey();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = {};
      if (activeTab !== 'all') params.status = activeTab;
      if (dateFrom) params.date_from = dateFrom;
      if (dateTo) params.date_to = dateTo;
      if (sortBy !== 'newest') params.sort = sortBy;
      params.page = page;
      params.limit = ORDERS_PAGE_SIZE;
      const [data, bundleData] = await Promise.all([
        api.getOrders(params),
        api.getBundleOrders().catch(() => ({ data: [] })),
      ]);
      const res = normalizePage(data);
      setAllOrders(res.items);
      setTotal(res.total);
      setBundleOrders(bundleData?.data ?? []);
    } catch (err) {
      setError(getErrorMessage(err));
      setAllOrders([]);
    } finally {
      setLoading(false);
    }
  }, [activeTab, dateFrom, dateTo, sortBy, page]);

  useEffect(() => {
    load();
  }, [load]);

  // SSE: real-time order status updates
  useEffect(() => {
    let cancelled = false;
    async function connect() {
      const url = await api.getOrdersStreamUrl();
      if (cancelled) return;
      const es = new EventSource(url);
      esRef.current = es;
      es.onmessage = (e) => {
        try {
          const { id, status } = JSON.parse(e.data);
          setAllOrders((prev) => prev.map((o) => (o.id === id ? { ...o, status } : o)));
        } catch {
          /* ignore malformed */
        }
      };
      es.onerror = () => {
        es.close();
        esRef.current = null;
        if (!retriedRef.current) {
          retriedRef.current = true;
          reconnectTimerRef.current = setTimeout(connect, 5000);
        } else {
          setSseError(true);
        }
      };
    }
    connect();
    return () => {
      cancelled = true;
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll `confirming` orders every 5 s, giving up after 2 min (SSE also pushes updates).
  const confirmingIds = allOrders.filter((o) => o.status === 'confirming').map((o) => o.id).join(',');
  useEffect(() => {
    if (!confirmingIds) return undefined;
    const ids = confirmingIds.split(',').map(Number);
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      if (Date.now() - startedAt >= CONFIRMING_POLL_MAX_MS) {
        clearInterval(timer);
        return;
      }
      const results = await Promise.allSettled(ids.map((id) => api.getOrderStatus(id)));
      const updates = {};
      results.forEach((r, i) => {
        if (r.status === 'fulfilled' && r.value?.status) updates[ids[i]] = r.value.status;
      });
      if (Object.keys(updates).length) {
        setAllOrders((prev) =>
          prev.map((o) => (updates[o.id] && updates[o.id] !== o.status ? { ...o, status: updates[o.id] } : o))
        );
      }
    }, CONFIRMING_POLL_MS);
    return () => clearInterval(timer);
  }, [confirmingIds]);

  async function handleRetry(order) {
    setRetryingId(order.id);
    setRetryMsg((prev) => ({ ...prev, [order.id]: '' }));
    try {
      const body = { product_id: order.product_id, quantity: order.quantity };
      if (order.address_id) body.address_id = order.address_id;
      if (order.weight) body.weight = order.weight;
      if (order.custom_price) body.custom_price = order.custom_price;
      const res = await api.placeOrder(body, newIdempotencyKey());
      setRetryMsg((prev) => ({ ...prev, [order.id]: `New order #${res.orderId} placed.` }));
      load();
    } catch (e) {
      setRetryMsg((prev) => ({ ...prev, [order.id]: getErrorMessage(e) }));
    } finally {
      setRetryingId(null);
    }
  }

  async function handleClaim(orderId) {
    setClaimingId(orderId);
    setClaimError((prev) => ({ ...prev, [orderId]: '' }));
    try {
      await api.claimPreorder(orderId, claimAttempt.keyFor({ orderId }));
      claimAttempt.settle();
      load();
    } catch (e) {
      claimAttempt.settle(e);
      setClaimError((prev) => ({ ...prev, [orderId]: getErrorMessage(e) }));
    } finally {
      setClaimingId(null);
    }
  }

  async function handleRefund(orderId) {
    setRefundingId(orderId);
    setRefundError((prev) => ({ ...prev, [orderId]: '' }));
    try {
      await api.refundEscrow(orderId);
      load();
    } catch (e) {
      setRefundError((prev) => ({ ...prev, [orderId]: getErrorMessage(e) }));
    } finally {
      setRefundingId(null);
    }
  }

  async function handleFileReturn(orderId) {
    if (!returnReason.trim()) return;
    setReturnLoading(true);
    const reason = returnReason.trim();
    try {
      await api.fileReturn(orderId, reason, returnAttempt.keyFor({ orderId, reason }));
      returnAttempt.settle();
      setReturnModal(null);
      setReturnReason('');
      setReturnMsg((prev) => ({
        ...prev,
        [orderId]: { type: 'ok', text: 'Return request filed' },
      }));
      load();
    } catch (e) {
      returnAttempt.settle(e);
      setReturnMsg((prev) => ({ ...prev, [orderId]: { type: 'err', text: getErrorMessage(e) } }));
    } finally {
      setReturnLoading(false);
    }
  }

  async function handleExport(format) {
    setExporting(format);
    setExportError(null);
    try {
      await api.exportOrders(format);
    } catch (e) {
      setExportError(getErrorMessage(e));
    } finally {
      setExporting(null);
    }
  }

  const stats = {
    total: allOrders.length,
    paid: allOrders.filter((o) => o.status === 'paid').length,
    pending: allOrders.filter((o) => o.status === 'pending').length,
    failed: allOrders.filter((o) => o.status === 'failed').length,
    spent: allOrders
      .filter((o) => o.status === 'paid')
      .reduce((sum, o) => sum + parseFloat(o.total_price || 0), 0),
  };

  let visible = activeTab === 'all' ? allOrders : allOrders.filter((o) => o.status === activeTab);
  if (dateFrom) {
    const from = new Date(dateFrom);
    visible = visible.filter((o) => new Date(o.created_at) >= from);
  }
  if (dateTo) {
    const to = new Date(dateTo + 'T23:59:59');
    visible = visible.filter((o) => new Date(o.created_at) <= to);
  }
  if (sortBy === 'oldest') {
    visible = [...visible].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  } else if (sortBy === 'total_asc') {
    visible = [...visible].sort((a, b) => parseFloat(a.total_price) - parseFloat(b.total_price));
  } else if (sortBy === 'total_desc') {
    visible = [...visible].sort((a, b) => parseFloat(b.total_price) - parseFloat(a.total_price));
  } else {
    visible = [...visible].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }

  return (
    <div style={s.page}>
      <Helmet>
        <title>My Orders – Farmers Marketplace</title>
        <meta name="description" content="View and track your orders on Farmers Marketplace." />
      </Helmet>
      <div style={s.title}>📦 My Orders</div>
      <div style={s.sub}>Track your purchases and verify transactions</div>

      {exportError && (
        <div
          style={{
            background: '#fee',
            color: '#c0392b',
            border: '1px solid #f5a5a5',
            borderRadius: 8,
            padding: 16,
            marginBottom: 20,
          }}
        >
          ⚠️ {exportError}
        </div>
      )}

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'inline-block', position: 'relative' }}>
          <button
            style={{
              background: '#2d6a4f',
              color: '#fff',
              border: 'none',
              borderRadius: 8,
              padding: '8px 16px',
              cursor: exporting ? 'not-allowed' : 'pointer',
              fontSize: 13,
              fontWeight: 600,
              opacity: exporting ? 0.7 : 1,
            }}
            disabled={exporting}
            onClick={(e) => {
              const menu = e.currentTarget.nextElementSibling;
              menu.style.display = menu.style.display === 'block' ? 'none' : 'block';
            }}
          >
            {exporting ? `⏳ Exporting as ${exporting.toUpperCase()}...` : '📥 Export'}
          </button>
          <div
            style={{
              position: 'absolute',
              top: '100%',
              left: 0,
              marginTop: 4,
              background: '#fff',
              border: '1px solid #ddd',
              borderRadius: 8,
              boxShadow: '0 4px 12px rgba(0,0,0,0.1)',
              zIndex: 10,
              display: 'none',
              minWidth: 140,
            }}
            onClick={(e) => (e.currentTarget.style.display = 'none')}
          >
            <button
              style={{
                width: '100%',
                padding: '10px 16px',
                border: 'none',
                background: 'none',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 13,
                color: '#333',
                borderBottom: '1px solid #eee',
              }}
              onClick={() => handleExport('csv')}
              disabled={exporting}
            >
              📄 Export as CSV
            </button>
            <button
              style={{
                width: '100%',
                padding: '10px 16px',
                border: 'none',
                background: 'none',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: 13,
                color: '#333',
              }}
              onClick={() => handleExport('pdf')}
              disabled={exporting}
            >
              📋 Export as PDF
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div
          style={{
            background: '#fee',
            color: '#c0392b',
            border: '1px solid #f5a5a5',
            borderRadius: 8,
            padding: 16,
            marginBottom: 20,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>⚠️ {error}</span>
          <button
            style={{
              background: '#c0392b',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '6px 12px',
              cursor: 'pointer',
              fontSize: 12,
              fontWeight: 600,
            }}
            onClick={load}
          >
            Retry
          </button>
        </div>
      )}

      {sseError && (
        <div
          style={{
            background: '#fff8e1',
            color: '#856404',
            border: '1px solid #f9a825',
            borderRadius: 8,
            padding: '10px 16px',
            marginBottom: 16,
            fontSize: 13,
          }}
        >
          ⚡ Live updates unavailable — refresh to see latest status.
        </div>
      )}

      {loading && !error ? (
        <div role="status" aria-busy="true" aria-label="Loading orders">
          <div style={s.card}>
            {[0, 1, 2, 3].map((i) => <SkeletonOrderRow key={i} />)}
          </div>
        </div>
      ) : (
        <>
          <div style={s.stats}>
            <div style={s.statCard}>
              <div style={s.statNum}>{stats.total}</div>
              <div style={s.statLabel}>Total Orders</div>
            </div>
            <div style={s.statCard}>
              <div style={{ ...s.statNum, color: '#2d6a4f' }}>{stats.paid}</div>
              <div style={s.statLabel}>Paid</div>
            </div>
            <div style={s.statCard}>
              <div style={{ ...s.statNum, color: '#856404' }}>{stats.pending}</div>
              <div style={s.statLabel}>Pending</div>
            </div>
            <div style={s.statCard}>
              <div style={{ ...s.statNum, color: '#c0392b' }}>{stats.failed}</div>
              <div style={s.statLabel}>Failed</div>
            </div>
            <div style={s.statCard}>
              <div style={s.statNum}>{stats.spent.toFixed(2)}</div>
              <div style={s.statLabel}>XLM Spent</div>
            </div>
          </div>

          <div style={s.filters}>
            <label htmlFor="orders-date-from" style={s.filterLabel}>From:</label>
            <input
              id="orders-date-from"
              type="date"
              style={s.dateInput}
              value={dateFrom}
              max={dateTo || undefined}
              onChange={(e) => setFilterParam('date_from', e.target.value)}
            />
            <label htmlFor="orders-date-to" style={s.filterLabel}>To:</label>
            <input
              id="orders-date-to"
              type="date"
              style={s.dateInput}
              value={dateTo}
              min={dateFrom || undefined}
              onChange={(e) => setFilterParam('date_to', e.target.value)}
            />
            <label htmlFor="orders-sort" style={s.filterLabel}>Sort:</label>
            <select
              id="orders-sort"
              style={s.sortSelect}
              value={sortBy}
              onChange={(e) =>
                setFilterParam('sort', e.target.value === 'newest' ? '' : e.target.value)
              }
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="total_desc">Total ↓</option>
              <option value="total_asc">Total ↑</option>
            </select>
            {(dateFrom || dateTo) && (
              <button
                style={s.clearBtn}
                onClick={() => {
                  const p = {};
                  if (activeTab !== 'all') p.status = activeTab;
                  if (sortBy !== 'newest') p.sort = sortBy;
                  setSearchParams(p, { replace: true });
                }}
              >
                Clear dates
              </button>
            )}
          </div>

          <div style={s.tabs}>
            {FILTER_TABS.map((status) => {
              const count =
                status === 'all'
                  ? allOrders.length
                  : allOrders.filter((o) => o.status === status).length;
              return (
                <button
                  key={status}
                  style={{ ...s.tab, ...(activeTab === status ? s.tabActive : {}) }}
                  onClick={() => setActiveTab(status)}
                >
                  {status === 'all'
                    ? '🗂 All'
                    : `${STATUS_ICON[status]} ${status.charAt(0).toUpperCase() + status.slice(1)}`}{' '}
                  <span style={{ opacity: 0.75 }}>({count})</span>
                </button>
              );
            })}
          </div>

          <div style={s.card}>
            {visible.length === 0 ? (
              <div style={s.empty}>
                {activeTab === 'all'
                  ? 'No orders yet. Head to the marketplace to make a purchase.'
                  : `No ${activeTab} orders.`}
              </div>
            ) : (
              visible.map((o) => {
                const st = STATUS_STYLE[o.status] || { bg: '#eee', color: '#333' };
                return (
                  <div
                    key={o.id}
                    style={{ ...s.row, ...(hovered === o.id ? { background: '#fafafa' } : {}) }}
                    onMouseEnter={() => setHovered(o.id)}
                    onMouseLeave={() => setHovered(null)}
                  >
                    <div>
                      <div style={s.name}>{o.product_name}</div>
                      <div style={s.meta}>
                        {o.quantity} {o.unit} &nbsp;·&nbsp; from {o.farmer_name}
                      </div>
                      <Link
                        to={`/messages?to=${encodeURIComponent(o.farmer_id)}&order=${encodeURIComponent(o.id)}`}
                        style={{ fontSize: 13, color: '#2d6a4f' }}
                      >
                        {t('inbox.messageFarmer')}
                      </Link>
                      {o.address_label && (
                        <div style={s.address}>
                          📍 {o.address_label}: {o.address_street}, {o.address_city},{' '}
                          {o.address_country}
                          {o.address_postal_code ? ` ${o.address_postal_code}` : ''}
                        </div>
                      )}
                      <div style={s.meta}>
                        {new Date(o.created_at).toLocaleDateString(undefined, {
                          year: 'numeric',
                          month: 'short',
                          day: 'numeric',
                        })}{' '}
                        <span style={{ color: '#bbb' }}>
                          {new Date(o.created_at).toLocaleTimeString(undefined, {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      {o.is_preorder ? (
                        <div style={{ fontSize: 12, color: '#856404', marginTop: 4 }}>
                          Pre-Order
                          {o.preorder_delivery_date
                            ? ` · Expected delivery ${o.preorder_delivery_date}`
                            : ''}
                        </div>
                      ) : null}
                      <TxHashLink label="Payment" hash={o.stellar_tx_hash} />
                      <TxHashLink
                        label={settlementLabel(o.settlement_type)}
                        hash={o.settlement_tx_hash}
                      />
                      {o.stellar_memo && (
                        <div style={{ fontSize: 12, color: '#555', marginTop: 4 }}>
                          📝 Memo: <span style={{ fontFamily: 'monospace' }}>{o.stellar_memo}</span>
                        </div>
                      )}
                      <OrderStatusTimeline
                        order={o}
                        onRetry={handleRetry}
                        retrying={retryingId === o.id}
                      />
                      {retryMsg[o.id] && (
                        <div role="status" style={{ fontSize: 12, color: '#444', marginTop: 4 }}>
                          {retryMsg[o.id]}
                        </div>
                      )}
                      {['paid', 'processing', 'shipped', 'delivered'].includes(o.status) && (
                        <CarbonOffsetBadge orderId={o.id} />
                      )}
                      {o.harvest_batch_code && (
                        <div style={{ fontSize: 12, color: '#555', marginTop: 8 }}>
                          <span style={{ fontWeight: 600 }}>Harvest batch:</span>{' '}
                          {o.harvest_batch_code}
                          {o.harvest_batch_date ? ` · ${o.harvest_batch_date}` : ''}
                        </div>
                      )}
                      {/* Return request status */}
                      {o.return_status && (
                        <div style={{ marginTop: 8, fontSize: 12 }}>
                          <span
                            style={{
                              padding: '3px 10px',
                              borderRadius: 20,
                              fontWeight: 600,
                              background:
                                o.return_status === 'approved'
                                  ? '#d8f3dc'
                                  : o.return_status === 'rejected'
                                    ? '#fee'
                                    : '#fff3cd',
                              color:
                                o.return_status === 'approved'
                                  ? '#2d6a4f'
                                  : o.return_status === 'rejected'
                                    ? '#c0392b'
                                    : '#856404',
                            }}
                          >
                            ↩️ Return: {o.return_status}
                          </span>
                          {o.return_status === 'approved' && o.refund_tx_hash && (
                            <span
                              style={{
                                marginLeft: 8,
                                color: '#aaa',
                                fontFamily: 'monospace',
                                fontSize: 11,
                              }}
                            >
                              Refund TX:{' '}
                              <a
                                href={explorerUrl('tx', o.refund_tx_hash)}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: '#2d6a4f' }}
                              >
                                {o.refund_tx_hash.slice(0, 12)}…
                              </a>
                            </span>
                          )}
                          {o.return_status === 'rejected' && o.reject_reason && (
                            <span style={{ marginLeft: 8, color: '#888' }}>
                              — {o.reject_reason}
                            </span>
                          )}
                        </div>
                      )}
                      {/* File return button for delivered orders without a request */}
                      {user?.role === 'buyer' && o.status === 'delivered' && !o.return_status && (
                        <div style={{ marginTop: 8 }}>
                          {returnMsg[o.id] && (
                            <div
                              style={{
                                fontSize: 12,
                                color: returnMsg[o.id].type === 'ok' ? '#2d6a4f' : '#c0392b',
                                marginBottom: 4,
                              }}
                            >
                              {returnMsg[o.id].text}
                            </div>
                          )}
                          <button
                            style={{
                              fontSize: 12,
                              padding: '5px 14px',
                              borderRadius: 8,
                              border: '1px solid #c0392b',
                              cursor: 'pointer',
                              background: '#fff',
                              color: '#c0392b',
                              fontWeight: 600,
                            }}
                            onClick={() => {
                              setReturnModal(o.id);
                              setReturnReason('');
                            }}
                          >
                            ↩️ Request Return
                          </button>
                        </div>
                      )}
                      {o.escrow_status && o.escrow_status !== 'none' && (
                        <div style={{ marginTop: 8 }}>
                          <span
                            style={{
                              fontSize: 12,
                              padding: '3px 10px',
                              borderRadius: 20,
                              fontWeight: 600,
                              background:
                                o.escrow_status === 'funded'
                                  ? '#fff3cd'
                                  : o.escrow_status === 'claimed'
                                    ? '#d8f3dc'
                                    : '#eee',
                              color:
                                o.escrow_status === 'funded'
                                  ? '#856404'
                                  : o.escrow_status === 'claimed'
                                    ? '#2d6a4f'
                                    : '#555',
                            }}
                          >
                            🔒 Escrow: {o.escrow_status}
                          </span>
                          {o.escrow_balance_id && (
                            <div style={{ ...s.hash, marginTop: 4 }}>
                              Balance:{' '}
                              <a
                                href={explorerUrl('claimable-balance', o.escrow_balance_id)}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: '#2d6a4f' }}
                              >
                                {o.escrow_balance_id.slice(0, 20)}...
                              </a>
                            </div>
                          )}
                          {user?.role === 'farmer' && o.escrow_status === 'funded' && (
                            <div style={{ marginTop: 6 }}>
                              <button
                                style={{
                                  fontSize: 12,
                                  padding: '5px 14px',
                                  borderRadius: 8,
                                  border: 'none',
                                  cursor: o.status === 'delivered' ? 'pointer' : 'not-allowed',
                                  background: o.status === 'delivered' ? '#2d6a4f' : '#ccc',
                                  color: '#fff',
                                  fontWeight: 600,
                                }}
                                disabled={o.status !== 'delivered' || claimingId === o.id}
                                onClick={() => handleClaim(o.id)}
                              >
                                {claimingId === o.id ? 'Claiming...' : '💰 Claim Payment'}
                              </button>
                              {o.status !== 'delivered' && (
                                <span style={{ fontSize: 11, color: '#888', marginLeft: 8 }}>
                                  Mark as delivered first
                                </span>
                              )}
                              {claimError[o.id] && (
                                <div style={{ fontSize: 12, color: '#c0392b', marginTop: 4 }}>
                                  {claimError[o.id]}
                                </div>
                              )}
                            </div>
                          )}
                          {user?.role === 'buyer' &&
                            o.escrow_status === 'funded' &&
                            String(o.escrow_balance_id || '').startsWith('soroban:') &&
                            o.timeout_unix != null && (
                              <>
                                <EscrowCountdown
                                  timeoutUnix={o.timeout_unix}
                                  autoReleaseUnix={o.auto_release_unix}
                                  releaseAfterUnix={o.release_after_unix}
                                  onRefund={() => handleRefund(o.id)}
                                  refunding={refundingId === o.id}
                                />
                                {refundError[o.id] && (
                                  <div role="alert" style={{ fontSize: 12, color: '#c0392b', marginTop: 4 }}>
                                    {refundError[o.id]}
                                  </div>
                                )}
                              </>
                            )}
                        </div>
                      )}
                    </div>
                    <div style={s.right}>
                      <span style={{ ...s.badge, background: st.bg, color: st.color }}>
                        {STATUS_ICON[o.status]} {o.status}
                      </span>
                      <span style={s.price}>{parseFloat(o.total_price).toFixed(2)} XLM</span>
                      {o.dispute_id ? (
                        <button
                          type="button"
                          onClick={() => setDisputeViewId(o.id)}
                          style={{ fontSize: 12, padding: '5px 12px', borderRadius: 8, border: '1px solid #a04000', background: '#fff', color: '#a04000', cursor: 'pointer', fontWeight: 600 }}
                        >
                          ⚖️ View dispute
                        </button>
                      ) : (
                        user?.role === 'buyer' &&
                        o.status === 'paid' &&
                        o.escrow_status && o.escrow_status !== 'none' && (
                          <button
                            type="button"
                            onClick={() => setDisputeTarget(o)}
                            style={{ fontSize: 12, padding: '5px 12px', borderRadius: 8, border: '1px solid #b42318', background: '#fff', color: '#b42318', cursor: 'pointer', fontWeight: 600 }}
                          >
                            ⚠️ Open dispute
                          </button>
                        )
                      )}
                      {o.status === 'paid' && (
                        <button
                          style={{
                            fontSize: 12,
                            padding: '5px 12px',
                            borderRadius: 8,
                            border: '1px solid #2d6a4f',
                            cursor: downloadingReceipt === o.id ? 'not-allowed' : 'pointer',
                            background: '#fff',
                            color: '#2d6a4f',
                            fontWeight: 600,
                          }}
                          disabled={downloadingReceipt === o.id}
                          onClick={async () => {
                            setDownloadingReceipt(o.id);
                            setReceiptError((prev) => ({ ...prev, [o.id]: '' }));
                            try {
                              await api.downloadReceipt(o.id);
                            } catch (e) {
                              setReceiptError((prev) => ({ ...prev, [o.id]: getErrorMessage(e) }));
                            } finally {
                              setDownloadingReceipt(null);
                            }
                          }}
                        >
                          {downloadingReceipt === o.id ? '⏳' : '🧾'} Download Receipt
                        </button>
                      )}
                      {receiptError[o.id] && (
                        <div role="alert" style={{ color: '#c0392b', fontSize: 12, marginTop: 4 }}>
                          {receiptError[o.id]}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {bundleOrders.length > 0 && (
        <div style={{ marginTop: 32 }}>
          <div style={{ ...s.title, fontSize: 20, marginBottom: 16 }}>🎁 Bundle Orders</div>
          <div style={s.card}>
            {bundleOrders.map((o) => (
              <div key={o.id} style={s.row}>
                <div>
                  <div style={s.name}>{o.bundle_name}</div>
                  {o.bundle_description && <div style={s.meta}>{o.bundle_description}</div>}
                  <div style={s.meta}>
                    {new Date(o.created_at).toLocaleDateString(undefined, {
                      year: 'numeric',
                      month: 'short',
                      day: 'numeric',
                    })}
                  </div>
                  {o.stellar_tx_hash && (
                    <div style={s.hash}>
                      TX:{' '}
                      <a
                        href={explorerUrl('tx', o.stellar_tx_hash)}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: '#2d6a4f' }}
                      >
                        {o.stellar_tx_hash}
                      </a>
                    </div>
                  )}
                </div>
                <div style={s.right}>
                  <span
                    style={{
                      ...s.badge,
                      background: STATUS_STYLE[o.status]?.bg || '#eee',
                      color: STATUS_STYLE[o.status]?.color || '#333',
                    }}
                  >
                    {STATUS_ICON[o.status]} {o.status}
                  </span>
                  <span style={s.price}>{parseFloat(o.total_price).toFixed(2)} XLM</span>
                  <span
                    style={{ ...s.badge, background: '#fff3cd', color: '#856404', fontSize: 11 }}
                  >
                    Bundle
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Return request modal */}
      {disputeTarget && (
        <OpenDisputeModal
          order={disputeTarget}
          onClose={() => setDisputeTarget(null)}
          onOpened={() => {
            const id = disputeTarget.id;
            setDisputeTarget(null);
            setDisputeViewId(id);
            load();
          }}
        />
      )}
      {disputeViewId && (
        <DisputeDetail orderId={disputeViewId} onClose={() => setDisputeViewId(null)} />
      )}
      <Pagination
        page={page}
        totalPages={Math.ceil(total / ORDERS_PAGE_SIZE)}
        total={total}
        limit={ORDERS_PAGE_SIZE}
        onChange={setPage}
      />

      {returnModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.4)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
        >
          <div
            ref={returnDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="return-modal-title"
            tabIndex={-1}
            style={{
              background: '#fff',
              borderRadius: 12,
              padding: 24,
              width: '100%',
              maxWidth: 420,
              boxShadow: '0 4px 24px #0003',
            }}
          >
            <h2 id="return-modal-title" style={{ fontWeight: 700, fontSize: 16, margin: '0 0 12px' }}>↩️ Request Return</h2>
            <label htmlFor="return-reason" style={{ fontSize: 13, color: '#555', display: 'block', marginBottom: 6 }}>
              Reason for return
            </label>
            <textarea
              style={{
                width: '100%',
                padding: '9px 12px',
                border: '1px solid #ddd',
                borderRadius: 8,
                fontSize: 14,
                minHeight: 80,
                resize: 'vertical',
                boxSizing: 'border-box',
                marginBottom: 16,
              }}
              id="return-reason"
              value={returnReason}
              onChange={(e) => setReturnReason(e.target.value)}
              placeholder="Describe the issue (damaged, incorrect item, etc.)"
            />
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button
                style={{
                  padding: '8px 18px',
                  borderRadius: 8,
                  border: '1px solid #ddd',
                  cursor: 'pointer',
                  background: '#f5f5f5',
                  fontWeight: 600,
                }}
                onClick={() => setReturnModal(null)}
              >
                Cancel
              </button>
              <button
                style={{
                  padding: '8px 18px',
                  borderRadius: 8,
                  border: 'none',
                  cursor: returnLoading ? 'not-allowed' : 'pointer',
                  background: '#c0392b',
                  color: '#fff',
                  fontWeight: 600,
                }}
                disabled={returnLoading || !returnReason.trim()}
                onClick={() => handleFileReturn(returnModal)}
              >
                {returnLoading ? 'Submitting…' : 'Submit Request'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
