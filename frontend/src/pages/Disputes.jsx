import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import ImageUploadProgress from '../components/ImageUploadProgress';
import { api } from '../api/client';

const FILTERS = ['all', 'open', 'awaiting_me', 'under_review', 'resolved'];
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EVIDENCE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
const STELLAR_EXPERT_TX = 'https://stellar.expert/explorer/public/tx/';

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function formatCountdown(deadline, now) {
  if (!deadline) return null;
  const diff = new Date(deadline).getTime() - now;
  if (Number.isNaN(diff)) return null;
  if (diff <= 0) return { expired: true, label: '0h 0m' };
  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const label = days > 0 ? `${days}d ${hours}h ${minutes}m` : `${hours}h ${minutes}m`;
  return { expired: false, label };
}

function splitFromBps(buyerBps) {
  const bps = Number(buyerBps);
  if (!Number.isFinite(bps)) return null;
  const buyer = Math.max(0, Math.min(10000, bps)) / 100;
  return { buyer, farmer: 100 - buyer };
}

function statusKey(dispute) {
  if (dispute.status === 'resolved') return 'resolved';
  if (dispute.status === 'under_review') return 'under_review';
  if (dispute.awaitingResponseFrom === 'me' || dispute.awaiting_my_response) return 'awaiting_me';
  return 'open';
}

function EvidenceList({ items, t }) {
  if (!items || items.length === 0) {
    return <p className="text-sm text-gray-500">{t('disputes.noEvidence', 'No evidence uploaded yet.')}</p>;
  }
  return (
    <ul className="space-y-3">
      {items.map((item) => (
        <li key={item.id || item.url} className="flex items-start gap-3 rounded border p-3">
          {item.mimeType?.startsWith('image/') && item.url ? (
            <img
              src={item.url}
              alt={item.name || t('disputes.evidenceThumbnail', 'Evidence thumbnail')}
              className="h-16 w-16 rounded object-cover"
            />
          ) : (
            <span className="flex h-16 w-16 items-center justify-center rounded bg-gray-100 text-xs">
              {t('disputes.file', 'File')}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{item.name || t('disputes.evidence', 'Evidence')}</p>
            <p className="text-xs text-gray-500">
              {item.uploadedBy || item.party} · {formatDate(item.createdAt)}
            </p>
            <div className="mt-1 flex flex-wrap gap-3 text-sm">
              {item.url && (
                <a href={item.url} target="_blank" rel="noreferrer" className="text-blue-600 underline">
                  {t('disputes.openFile', 'Open file')}
                </a>
              )}
              {item.onChainHash && (
                <a
                  href={`${STELLAR_EXPERT_TX}${item.onChainHash}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-blue-600 underline"
                >
                  {t('disputes.viewOnChain', 'View on-chain hash')}
                </a>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function EvidenceUpload({ disputeId, onUploaded, t }) {
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [error, setError] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);

  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const handleFile = (event) => {
    const selected = event.target.files?.[0];
    setError(null);
    if (!selected) return;
    if (!ALLOWED_EVIDENCE_TYPES.includes(selected.type)) {
      setError(t('disputes.invalidType', 'Only PNG, JPEG, WebP, or PDF files are allowed.'));
      return;
    }
    if (selected.size > MAX_EVIDENCE_BYTES) {
      setError(t('disputes.tooLarge', 'File must be 10 MB or smaller.'));
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(selected);
    setPreviewUrl(URL.createObjectURL(selected));
  };

  const handleSubmit = async () => {
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const uploaded = await api.uploadDisputeEvidence(disputeId, form, (event) => {
        if (event.total) setProgress(Math.round((event.loaded / event.total) * 100));
      });
      onUploaded(uploaded);
      setFile(null);
      setProgress(0);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    } catch (err) {
      setError(err?.message || t('disputes.uploadFailed', 'Upload failed. Please try again.'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-3 rounded border p-4">
      <h3 className="font-semibold">{t('disputes.uploadEvidence', 'Upload evidence')}</h3>
      <input
        type="file"
        accept={ALLOWED_EVIDENCE_TYPES.join(',')}
        onChange={handleFile}
        aria-label={t('disputes.chooseFile', 'Choose evidence file')}
      />
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      {file && (
        <div className="space-y-2">
          <p className="text-sm">{file.name} ({Math.round(file.size / 1024)} KB)</p>
          {file.type.startsWith('image/') && previewUrl && (
            <img src={previewUrl} alt={t('disputes.preview', 'Preview')} className="max-h-48 rounded" />
          )}
          <ImageUploadProgress progress={progress} uploading={uploading} />
          <button
            type="button"
            onClick={handleSubmit}
            disabled={uploading}
            className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-50"
          >
            {uploading ? t('disputes.uploading', 'Uploading…') : t('disputes.submitEvidence', 'Submit evidence')}
          </button>
        </div>
      )}
    </div>
  );
}

function DisputeList() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [disputes, setDisputes] = useState([]);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    api.getDisputes()
      .then((data) => { if (active) setDisputes(Array.isArray(data) ? data : data?.disputes || []); })
      .catch((err) => { if (active) setError(err?.message || t('disputes.loadFailed', 'Could not load disputes.')); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [t]);

  const filtered = useMemo(
    () => (filter === 'all' ? disputes : disputes.filter((d) => statusKey(d) === filter)),
    [disputes, filter],
  );

  return (
    <main className="mx-auto max-w-4xl p-4">
      <h1 className="mb-4 text-2xl font-bold">{t('disputes.title', 'Disputes')}</h1>
      <div role="tablist" aria-label={t('disputes.filters', 'Dispute filters')} className="mb-4 flex flex-wrap gap-2">
        {FILTERS.map((key) => (
          <button
            key={key}
            role="tab"
            aria-selected={filter === key}
            onClick={() => setFilter(key)}
            className={`rounded px-3 py-1.5 text-sm ${filter === key ? 'bg-blue-600 text-white' : 'bg-gray-100'}`}
          >
            {t(`disputes.filter.${key}`, key.replace('_', ' '))}
          </button>
        ))}
      </div>
      {loading && <p>{t('common.loading', 'Loading…')}</p>}
      {error && <p role="alert" className="text-red-600">{error}</p>}
      {!loading && !error && filtered.length === 0 && (
        <p className="text-gray-500">{t('disputes.empty', 'No disputes found.')}</p>
      )}
      <ul className="space-y-3">
        {filtered.map((dispute) => (
          <li key={dispute.id}>
            <button
              type="button"
              onClick={() => navigate(`/disputes/${dispute.id}`)}
              className="w-full rounded border p-4 text-left hover:bg-gray-50"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {t('disputes.order', 'Order')} #{dispute.orderId}
                </span>
                <span className="rounded bg-gray-100 px-2 py-0.5 text-xs">
                  {t(`disputes.status.${statusKey(dispute)}`, statusKey(dispute).replace('_', ' '))}
                </span>
              </div>
              <p className="mt-1 text-sm text-gray-600">{dispute.reason}</p>
              {dispute.responseDeadline && (
                <p className="mt-1 text-xs text-gray-500">
                  {t('disputes.deadline', 'Response deadline')}: {formatDate(dispute.responseDeadline)}
                </p>
              )}
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}

function DisputeDetail() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [dispute, setDispute] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const timerRef = useRef(null);

  const load = useCallback(() => {
    setLoading(true);
    api.getDispute(id)
      .then((data) => setDispute(data))
      .catch((err) => setError(err?.message || t('disputes.loadFailed', 'Could not load dispute.')))
      .finally(() => setLoading(false));
  }, [id, t]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    timerRef.current = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timerRef.current);
  }, []);

  const countdown = dispute ? formatCountdown(dispute.responseDeadline, now) : null;
  const split = dispute?.resolution ? splitFromBps(dispute.resolution.buyerBps ?? dispute.resolution.buyer_bps) : null;

  if (loading) return <main className="mx-auto max-w-4xl p-4">{t('common.loading', 'Loading…')}</main>;
  if (error) return <main className="mx-auto max-w-4xl p-4"><p role="alert" className="text-red-600">{error}</p></main>;
  if (!dispute) return null;

  return (
    <main className="mx-auto max-w-4xl space-y-6 p-4">
      <Link to="/disputes" className="text-sm text-blue-600 underline">
        ← {t('disputes.backToList', 'Back to disputes')}
      </Link>
      <header>
        <h1 className="text-2xl font-bold">
          {t('disputes.order', 'Order')} #{dispute.orderId}
        </h1>
        <p className="text-sm text-gray-600">{dispute.reason}</p>
        {countdown && (
          <p role="timer" aria-live="polite" className={`mt-2 text-sm ${countdown.expired ? 'text-red-600' : 'text-amber-700'}`}>
            {countdown.expired
              ? t('disputes.deadlineExpired', 'Response deadline has passed.')
              : t('disputes.timeLeft', 'Time left to respond: {{time}}', { time: countdown.label })}
          </p>
        )}
      </header>

      <section aria-labelledby="timeline-heading">
        <h2 id="timeline-heading" className="mb-2 text-lg font-semibold">{t('disputes.timeline', 'Timeline')}</h2>
        <ol className="space-y-2 border-l pl-4">
          {(dispute.timeline || []).map((event, index) => (
            <li key={event.id || index} className="text-sm">
              <span className="font-medium">{event.label || event.type}</span>
              <span className="text-gray-500"> · {formatDate(event.createdAt)}</span>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="evidence-heading">
        <h2 id="evidence-heading" className="mb-2 text-lg font-semibold">{t('disputes.evidence', 'Evidence')}</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <h3 className="mb-2 font-medium">{t('disputes.buyerEvidence', 'Buyer evidence')}</h3>
            <EvidenceList items={dispute.buyerEvidence} t={t} />
          </div>
          <div>
            <h3 className="mb-2 font-medium">{t('disputes.farmerEvidence', 'Farmer evidence')}</h3>
            <EvidenceList items={dispute.farmerEvidence} t={t} />
          </div>
        </div>
        {dispute.status !== 'resolved' && (
          <div className="mt-4">
            <EvidenceUpload
              disputeId={dispute.id}
              t={t}
              onUploaded={(uploaded) => {
                setDispute((prev) => ({
                  ...prev,
                  buyerEvidence: prev.buyerEvidence ? [...prev.buyerEvidence, uploaded] : [uploaded],
                }));
              }}
            />
          </div>
        )}
      </section>

      <section aria-labelledby="messages-heading">
        <h2 id="messages-heading" className="mb-2 text-lg font-semibold">{t('disputes.messages', 'Messages')}</h2>
        {(dispute.messages || []).length === 0 ? (
          <p className="text-sm text-gray-500">{t('disputes.noMessages', 'No messages yet.')}</p>
        ) : (
          <ul className="space-y-2">
            {dispute.messages.map((message) => (
              <li key={message.id} className="rounded border p-3 text-sm">
                <p className="font-medium">{message.sender}</p>
                <p>{message.body}</p>
                <p className="text-xs text-gray-500">{formatDate(message.createdAt)}</p>
              </li>
            ))}
          </ul>
        )}
        {dispute.orderId && (
          <Link to={`/orders/${dispute.orderId}`} className="mt-2 inline-block text-sm text-blue-600 underline">
            {t('disputes.viewOrder', 'View linked order')}
          </Link>
        )}
      </section>

      {dispute.resolution && (
        <section aria-labelledby="resolution-heading" className="rounded border p-4">
          <h2 id="resolution-heading" className="mb-2 text-lg font-semibold">{t('disputes.resolution', 'Resolution')}</h2>
          {split && (
            <p>
              {t('disputes.split', 'Buyer {{buyer}}% · Farmer {{farmer}}%', {
                buyer: split.buyer,
                farmer: split.farmer,
              })}
            </p>
          )}
          {dispute.resolution.txHash && (
            <a
              href={`${STELLAR_EXPERT_TX}${dispute.resolution.txHash}`}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-blue-600 underline"
            >
              {t('disputes.viewTransaction', 'View resolution transaction')}
            </a>
          )}
        </section>
      )}
    </main>
  );
}

export default function Disputes() {
  const { id } = useParams();
  return id ? <DisputeDetail /> : <DisputeList />;
}
