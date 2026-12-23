import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import api from '../utils/api';
import { useToast } from '../context/ToastContext';

const POLL_INTERVAL_MS = 5000;
const ENDING_SOON_MS = 60 * 60 * 1000;

function maskBidder(name) {
  if (!name) return 'Anonymous';
  const str = String(name);
  if (str.length <= 2) return `${str[0] || '*'}***`;
  return `${str.slice(0, 2)}***${str.slice(-1)}`;
}

function formatMoney(value, currency = 'USD') {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(num);
  } catch {
    return `${num.toFixed(2)} ${currency}`;
  }
}

function formatCountdown(ms) {
  if (ms <= 0) return '00:00:00';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  const base = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  return days > 0 ? `${days}d ${base}` : base;
}

function useServerClock(serverTime) {
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (serverTime) {
      const parsed = new Date(serverTime).getTime();
      if (Number.isFinite(parsed)) {
        setOffset(parsed - Date.now());
      }
    }
  }, [serverTime]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  return now + offset;
}

function useAuctionPolling(fetcher, deps, enabled = true) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const result = await fetcherRef.current();
      setData(result);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    load(false);
    const id = setInterval(() => load(true), POLL_INTERVAL_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, loading, error, refresh: () => load(true) };
}

function classifyAuction(auction, serverNow) {
  const end = new Date(auction.endsAt || auction.endTime || auction.end_time).getTime();
  const start = new Date(auction.startsAt || auction.startTime || auction.start_time || 0).getTime();
  if (auction.status === 'ended' || (Number.isFinite(end) && end <= serverNow)) return 'ended';
  if (Number.isFinite(start) && start > serverNow) return 'upcoming';
  if (Number.isFinite(end) && end - serverNow <= ENDING_SOON_MS) return 'endingSoon';
  return 'live';
}

function AuctionCard({ auction, serverNow, t }) {
  const category = classifyAuction(auction, serverNow);
  const end = new Date(auction.endsAt || auction.endTime || auction.end_time).getTime();
  const remaining = Number.isFinite(end) ? end - serverNow : 0;
  const currentPrice = auction.currentPrice ?? auction.current_price ?? auction.startingPrice ?? auction.starting_price;
  const currency = auction.currency || 'USD';

  return (
    <Link to={`/auctions/${auction.id}`} className="auction-card">
      <div className="auction-card__header">
        <h3>{auction.title || auction.productName || auction.product_name || `Auction #${auction.id}`}</h3>
        <span className={`auction-badge auction-badge--${category}`}>
          {t(`auctions.status.${category}`, category)}
        </span>
      </div>
      <p className="auction-card__price">{formatMoney(currentPrice, currency)}</p>
      {category !== 'ended' && (
        <p className="auction-card__countdown">
          {t('auctions.endsIn', 'Ends in')} {formatCountdown(remaining)}
        </p>
      )}
    </Link>
  );
}

export function AuctionsListPage() {
  const { t } = useTranslation();
  const { data, loading, error } = useAuctionPolling(
    async () => {
      const res = await api.get('/auctions');
      return res.data;
    },
    []
  );

  const serverNow = useServerClock(data?.serverTime || data?.server_time);
  const auctions = useMemo(() => {
    const list = Array.isArray(data) ? data : data?.auctions || data?.items || [];
    return list;
  }, [data]);

  const grouped = useMemo(() => {
    const groups = { live: [], endingSoon: [], upcoming: [], ended: [] };
    auctions.forEach((auction) => {
      groups[classifyAuction(auction, serverNow)].push(auction);
    });
    return groups;
  }, [auctions, serverNow]);

  if (loading && !data) return <div className="auctions-page">{t('common.loading', 'Loading...')}</div>;
  if (error && !data) return <div className="auctions-page">{t('auctions.loadError', 'Failed to load auctions.')}</div>;

  const sections = [
    { key: 'live', title: t('auctions.sections.live', 'Live') },
    { key: 'endingSoon', title: t('auctions.sections.endingSoon', 'Ending soon') },
    { key: 'upcoming', title: t('auctions.sections.upcoming', 'Upcoming') },
    { key: 'ended', title: t('auctions.sections.ended', 'Ended') },
  ];

  return (
    <div className="auctions-page">
      <h1>{t('auctions.title', 'Auctions')}</h1>
      {sections.map(({ key, title }) => (
        <section key={key} className="auctions-section">
          <h2>{title}</h2>
          {grouped[key].length === 0 ? (
            <p className="auctions-empty">{t('auctions.empty', 'No auctions here yet.')}</p>
          ) : (
            <div className="auctions-grid">
              {grouped[key].map((auction) => (
                <AuctionCard key={auction.id} auction={auction} serverNow={serverNow} t={t} />
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

export function AuctionDetailPage() {
  const { id } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const toast = useToast();
  const [bidAmount, setBidAmount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [bidError, setBidError] = useState(null);
  const lastLeadingRef = useRef(null);
  const idempotencyKeyRef = useRef(null);

  const { data, loading, error, refresh } = useAuctionPolling(
    async () => {
      const res = await api.get(`/auctions/${id}`);
      return res.data;
    },
    [id]
  );

  const auction = data?.auction || data;
  const serverNow = useServerClock(data?.serverTime || data?.server_time || auction?.serverTime);

  const bids = useMemo(() => {
    const list = data?.bids || auction?.bids || [];
    return [...list].sort((a, b) => new Date(b.createdAt || b.created_at) - new Date(a.createdAt || a.created_at));
  }, [data, auction]);

  const currentPrice = auction?.currentPrice ?? auction?.current_price ?? auction?.startingPrice ?? auction?.starting_price ?? 0;
  const minIncrement = auction?.minIncrement ?? auction?.min_increment ?? auction?.bidIncrement ?? 0;
  const minimumNextBid = auction?.minimumNextBid ?? auction?.minimum_next_bid ?? Number(currentPrice) + Number(minIncrement);
  const currency = auction?.currency || 'USD';
  const end = new Date(auction?.endsAt || auction?.endTime || auction?.end_time).getTime();
  const remaining = Number.isFinite(end) ? end - serverNow : 0;
  const isEnded = auction?.status === 'ended' || remaining <= 0;
  const extensions = auction?.extensions ?? auction?.antiSnipingExtensions ?? auction?.anti_sniping_extensions ?? 0;

  useEffect(() => {
    if (!auction) return;
    const leadingId = auction.leadingBidderId ?? auction.leading_bidder_id ?? auction.highestBidderId ?? auction.highest_bidder_id;
    const currentUserId = auction.currentUserId ?? auction.current_user_id;
    if (lastLeadingRef.current && currentUserId && lastLeadingRef.current === currentUserId && leadingId && leadingId !== currentUserId) {
      toast?.info?.(t('auctions.outbidToast', 'You have been outbid on this auction.'));
    }
    if (leadingId) lastLeadingRef.current = leadingId;
  }, [auction, toast, t]);

  const handleBid = async (event) => {
    event.preventDefault();
    setBidError(null);
    const amount = Number(bidAmount);
    if (!Number.isFinite(amount) || amount < Number(minimumNextBid)) {
      setBidError(t('auctions.bidTooLow', 'Bid must be at least the minimum next bid.'));
      return;
    }
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = `${id}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    setSubmitting(true);
    try {
      await api.post(
        `/auctions/${id}/bids`,
        { amount },
        { headers: { 'Idempotency-Key': idempotencyKeyRef.current } }
      );
      idempotencyKeyRef.current = null;
      setBidAmount('');
      toast?.success?.(t('auctions.bidPlaced', 'Bid placed successfully.'));
      refresh();
    } catch (err) {
      const status = err?.response?.status;
      const code = err?.response?.data?.code || err?.response?.data?.error;
      if (status === 409 && code === 'auction_closed') {
        setBidError(t('auctions.auctionClosed', 'This auction has already closed.'));
        refresh();
      } else {
        setBidError(err?.response?.data?.message || t('auctions.bidFailed', 'Failed to place bid.'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !data) return <div className="auction-detail">{t('common.loading', 'Loading...')}</div>;
  if (error && !data) return <div className="auction-detail">{t('auctions.loadError', 'Failed to load auction.')}</div>;
  if (!auction) return <div className="auction-detail">{t('auctions.notFound', 'Auction not found.')}</div>;

  return (
    <div className="auction-detail">
      <button type="button" className="auction-detail__back" onClick={() => navigate('/auctions')}>
        {t('auctions.backToList', 'Back to auctions')}
      </button>
      <h1>{auction.title || auction.productName || auction.product_name || `Auction #${auction.id}`}</h1>

      <div className="auction-detail__summary">
        <p>
          <strong>{t('auctions.currentPrice', 'Current price')}:</strong> {formatMoney(currentPrice, currency)}
        </p>
        <p>
          <strong>{t('auctions.minimumNextBid', 'Minimum next bid')}:</strong> {formatMoney(minimumNextBid, currency)}
        </p>
        <p>
          <strong>{t('auctions.timeRemaining', 'Time remaining')}:</strong>{' '}
          {isEnded ? t('auctions.ended', 'Ended') : formatCountdown(remaining)}
        </p>
        {extensions > 0 && (
          <p className="auction-detail__extensions">
            {t('auctions.extended', 'Extended {{count}} time(s) to prevent sniping.', { count: extensions })}
          </p>
        )}
      </div>

      {!isEnded && (
        <form className="auction-bid-form" onSubmit={handleBid}>
          <label htmlFor="bid-amount">{t('auctions.yourBid', 'Your bid')}</label>
          <input
            id="bid-amount"
            type="number"
            min={minimumNextBid}
            step="0.01"
            value={bidAmount}
            onChange={(e) => setBidAmount(e.target.value)}
            disabled={submitting}
            required
          />
          <button type="submit" disabled={submitting}>
            {submitting ? t('auctions.placingBid', 'Placing bid...') : t('auctions.placeBid', 'Place bid')}
          </button>
          {bidError && <p className="auction-bid-form__error">{bidError}</p>}
        </form>
      )}

      <section className="auction-bid-history">
        <h2>{t('auctions.bidHistory', 'Bid history')}</h2>
        {bids.length === 0 ? (
          <p>{t('auctions.noBids', 'No bids yet.')}</p>
        ) : (
          <ul>
            {bids.map((bid) => (
              <li key={bid.id}>
                <span>{maskBidder(bid.bidderName || bid.bidder_name || bid.bidder?.name)}</span>{' '}
                <span>{formatMoney(bid.amount, currency)}</span>{' '}
                <time>{new Date(bid.createdAt || bid.created_at).toLocaleString()}</time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export default AuctionsListPage;
