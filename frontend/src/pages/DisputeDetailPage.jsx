import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import ImageUploadProgress from '../components/ImageUploadProgress';
import { api } from '../api/client';

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EVIDENCE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
const STELLAR_EXPERT_TX = 'https://stellar.expert/explorer/public/tx/';

const STATUS_KEYS = {
  open: 'disputes.status.open',
  awaiting_response: 'disputes.status.awaitingResponse',
  under_review: 'disputes.status.underReview',
  resolved: 'disputes.status.resolved',
};

function formatRemaining(ms) {
  if (ms <= 0) return '00:00:00';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return days > 0
    ? `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function useCountdown(deadline) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [deadline]);
  if (!deadline) return null;
  const target = new Date(deadline).getTime();
  if (Number.isNaN(target)) return null;
  return target - now;
}

function DisputeList({ disputes, loading, error, filter, onFilterChange, t }) {
  const filters = ['all', 'open', 'awaiting_response', 'under_review', 'resolved'];
  const visible = useMemo(
    () => (filter === 'all' ? disputes : disputes.filter((d) => d.status === filter)),
    [disputes, filter],
  );

  return (
    <section aria-labelledby="disputes-heading">
      <h1 id="disputes-heading">{t('disputes.title', 'Disputes')}</h1>
      <div role="tablist" aria-label={t('disputes.filters', 'Filter disputes')}>
        {filters.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
            onClick={() => onFilterChange(key)}
          >
            {key === 'all' ? t('disputes.filtersAll', 'All') : t(STATUS_KEYS[key], key)}
          </button>
        ))}
      </div>
      {loading && <p role="status">{t('common.loading', 'Loading…')}</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && visible.length === 0 && (
        <p>{t('disputes.empty', 'No disputes found.')}</p>
      )}
      <ul>
        {visible.map((dispute) => (
          <li key={dispute.id}>
            <Link to={`/disputes/${dispute.id}`}>
              <strong>{dispute.order_id ? `#${dispute.order_id}` : `#${dispute.id}`}</strong>{' '}
              <span>{t(STATUS_KEYS[dispute.status] || dispute.status, dispute.status)}</span>
              {dispute.response_deadline && dispute.status !== 'resolved' && (
                <span>
                  {' '}
                  — {t('disputes.deadline', 'Response deadline')}:{' '}
                  {new Date(dispute.response_deadline).toLocaleString()}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function EvidenceUpload({ disputeId, onUploaded, t }) {
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [error, setError] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const handleSelect = (event) => {
    const selected = event.target.files && event.target.files[0];
    setError(null);
    if (!selected) return;
    if (!ALLOWED_EVIDENCE_TYPES.includes(selected.type)) {
      setError(t('disputes.evidence.invalidType', 'Unsupported file type.'));
      return;
    }
    if (selected.size > MAX_EVIDENCE_BYTES) {
      setError(t('disputes.evidence.tooLarge', 'File exceeds the 10MB limit.'));
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(selected);
    setPreviewUrl(selected.type.startsWith('image/') ? URL.createObjectURL(selected) : null);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!file) return;
    setUploading(true);
    setProgress(0);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      await api.post(`/disputes/${disputeId}/evidence`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: (e) => {
          if (e.total) setProgress(Math.round((e.loaded / e.total) * 100));
        },
      });
      setFile(null);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      if (inputRef.current) inputRef.current.value = '';
      onUploaded();
    } catch (err) {
      setError(err?.message || t('disputes.evidence.uploadFailed', 'Upload failed.'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} aria-label={t('disputes.evidence.upload', 'Upload evidence')}>
      <label htmlFor="evidence-file">{t('disputes.evidence.choose', 'Choose evidence file')}</label>
      <input
        id="evidence-file"
        ref={inputRef}
        type="file"
        accept={ALLOWED_EVIDENCE_TYPES.join(',')}
        onChange={handleSelect}
        disabled={uploading}
      />
      {error && <p role="alert">{error}</p>}
      {file && (
        <div>
          <p>{file.name} ({(file.size / 1024).toFixed(1)} KB)</p>
          {previewUrl && (
            <img src={previewUrl} alt={t('disputes.evidence.preview', 'Evidence preview')} width={160} />
          )}
        </div>
      )}
      {uploading && <ImageUploadProgress progress={progress} />}
      <button type="submit" disabled={!file || uploading}>
        {t('disputes.evidence.submit', 'Upload evidence')}
      </button>
    </form>
  );
}

function DisputeDetail({ disputeId, t }) {
  const [dispute, setDispute] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const remaining = useCountdown(dispute?.response_deadline);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get(`/disputes/${disputeId}`);
      setDispute(data);
    } catch (err) {
      setError(err?.message || t('disputes.loadFailed', 'Failed to load dispute.'));
    } finally {
      setLoading(false);
    }
  }, [disputeId, t]);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <p role="status">{t('common.loading', 'Loading…')}</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!dispute) return null;

  const evidence = dispute.evidence || [];
  const messages = dispute.messages || [];
  const timeline = dispute.timeline || [];
  const buyerBps = dispute.resolution?.buyer_bps;
  const farmerBps = typeof buyerBps === 'number' ? 10000 - buyerBps : null;

  return (
    <section aria-labelledby="dispute-detail-heading">
      <h1 id="dispute-detail-heading">
        {t('disputes.detailTitle', 'Dispute')} #{dispute.id}
      </h1>
      <p>
        {t('disputes.statusLabel', 'Status')}:{' '}
        {t(STATUS_KEYS[dispute.status] || dispute.status, dispute.status)}
      </p>
      {dispute.order_id && (
        <p>
          {t('disputes.order', 'Order')}: <Link to={`/orders/${dispute.order_id}`}>#{dispute.order_id}</Link>
        </p>
      )}
      {dispute.response_deadline && dispute.status !== 'resolved' && (
        <p role="timer" aria-live="polite">
          {t('disputes.responseDeadline', 'Response deadline')}:{' '}
          {remaining !== null ? formatRemaining(remaining) : new Date(dispute.response_deadline).toLocaleString()}
        </p>
      )}

      {dispute.resolution && (
        <div>
          <h2>{t('disputes.resolution', 'Resolution')}</h2>
          {typeof buyerBps === 'number' && (
            <p>
              {t('disputes.split', 'Split')}: {t('disputes.buyer', 'Buyer')} {(buyerBps / 100).toFixed(2)}% /{' '}
              {t('disputes.farmer', 'Farmer')} {(farmerBps / 100).toFixed(2)}%
            </p>
          )}
          {dispute.resolution.tx_hash && (
            <p>
              <a
                href={`${STELLAR_EXPERT_TX}${dispute.resolution.tx_hash}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('disputes.viewTransaction', 'View transaction')}
              </a>
            </p>
          )}
        </div>
      )}

      <div>
        <h2>{t('disputes.timeline', 'Timeline')}</h2>
        <ol>
          {timeline.map((entry, index) => (
            <li key={entry.id || index}>
              {entry.created_at ? new Date(entry.created_at).toLocaleString() : ''} — {entry.description || entry.status}
            </li>
          ))}
        </ol>
      </div>

      <div>
        <h2>{t('disputes.evidence.title', 'Evidence')}</h2>
        <ul>
          {evidence.map((item) => (
            <li key={item.id}>
              <span>{item.party || item.uploaded_by}</span>{' '}
              {item.url && (
                <a href={item.url} target="_blank" rel="noopener noreferrer">
                  {item.filename || t('disputes.evidence.file', 'File')}
                </a>
              )}
              {item.thumbnail_url && (
                <img src={item.thumbnail_url} alt={item.filename || t('disputes.evidence.thumbnail', 'Evidence thumbnail')} width={80} />
              )}
              {item.on_chain_hash && (
                <span>
                  {' '}
                  <a
                    href={`https://stellar.expert/explorer/public/tx/${item.on_chain_hash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('disputes.evidence.onChainHash', 'On-chain hash')}: {item.on_chain_hash.slice(0, 10)}…
                  </a>
                </span>
              )}
            </li>
          ))}
        </ul>
        {dispute.status !== 'resolved' && (
          <EvidenceUpload disputeId={dispute.id} onUploaded={load} t={t} />
        )}
      </div>

      <div>
        <h2>{t('disputes.messages', 'Messages')}</h2>
        <ul>
          {messages.map((message) => (
            <li key={message.id}>
              <strong>{message.sender || message.author}</strong>: {message.body || message.content}
              {message.order_id && (
                <span>
                  {' '}
                  (<Link to={`/orders/${message.order_id}`}>#{message.order_id}</Link>)
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export default function DisputeDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [disputes, setDisputes] = useState([]);
  const [loading, setLoading] = useState(!id);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('all');

  useEffect(() => {
    if (id) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .get('/disputes')
      .then((data) => {
        if (!cancelled) setDisputes(Array.isArray(data) ? data : data?.disputes || []);
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || t('disputes.loadFailed', 'Failed to load disputes.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, t]);

  if (id) {
    return (
      <main>
        <button type="button" onClick={() => navigate('/disputes')}>
          {t('disputes.back', 'Back to disputes')}
        </button>
        <DisputeDetail disputeId={id} t={t} />
      </main>
    );
  }

  return (
    <main>
      <DisputeList
        disputes={disputes}
        loading={loading}
        error={error}
        filter={filter}
        onFilterChange={setFilter}
        t={t}
      />
    </main>
  );
}
