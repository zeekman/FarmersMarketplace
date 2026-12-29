import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import TwoFactorAuth from '../../components/TwoFactorAuth';
import { useConfirm } from '../../hooks/useConfirm';
import { useStepUp } from '../../hooks/useStepUp';
import { getErrorMessage } from '../../utils/errorMessages';
import { parseUserAgent } from '../../utils/userAgent';

const s = {
  card: { background: 'var(--color-bg-primary)', borderRadius: 12, padding: 24, boxShadow: 'var(--shadow-md)', marginBottom: 24 },
  title: { fontSize: 16, fontWeight: 700, color: 'var(--color-text-primary)', margin: '0 0 4px' },
  desc: { fontSize: 13, color: 'var(--color-text-muted)', marginBottom: 16, lineHeight: 1.5 },
  list: { listStyle: 'none', margin: 0, padding: 0 },
  row: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '12px 0', borderBottom: '1px solid var(--color-border)' },
  meta: { fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2 },
  badge: { marginInlineStart: 8, background: 'var(--color-primary-lightest)', color: 'var(--color-primary)', borderRadius: 6, padding: '2px 8px', fontSize: 11, fontWeight: 700 },
  btn: { background: 'var(--color-bg-primary)', color: 'var(--color-danger)', border: '1px solid var(--color-danger)', borderRadius: 8, padding: '8px 14px', cursor: 'pointer', fontWeight: 600, fontSize: 13, minHeight: 40 },
  err: { color: 'var(--color-danger)', fontSize: 13, marginBottom: 12 },
};

const formatDate = (value, locale) => (value ? new Date(value).toLocaleString(locale) : '—');

function ActiveSessions() {
  const { t, i18n } = useTranslation();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const { confirm, confirmDialog } = useConfirm();
  const { withStepUp, stepUpDialog } = useStepUp();
  const [sessions, setSessions] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () => api.getSessions().then((res) => setSessions(res?.data ?? [])).catch((e) => setError(getErrorMessage(e))),
    []
  );
  useEffect(() => { load(); }, [load]);

  function deviceName(session) {
    const { browser, os } = parseUserAgent(session.user_agent);
    if (browser && os) return t('security.browserOnOs', { browser, os });
    return browser || os || t('security.unknownDevice');
  }

  async function revoke(title, description, action) {
    const ok = await confirm({
      title,
      description,
      confirmLabel: t('security.signOut'),
      cancelLabel: t('settings.cancel'),
      destructive: true,
    });
    if (!ok) return false;
    setError('');
    setBusy(true);
    try {
      return Boolean(await withStepUp(action));
    } catch (e) {
      setError(getErrorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(session) {
    const done = await revoke(
      t('security.confirmOne', { device: deviceName(session) }),
      t(session.current ? 'security.confirmCurrentDesc' : 'security.confirmOneDesc'),
      (code) => api.revokeSession(session.id, code)
    );
    if (!done) return;
    if (session.current) {
      await logout();
      navigate('/login');
    } else {
      load();
    }
  }

  async function handleRevokeOthers() {
    const done = await revoke(t('security.confirmOthers'), t('security.confirmOthersDesc'), (code) => api.revokeOtherSessions(code));
    if (done) load();
  }

  return (
    <section style={s.card} aria-labelledby="active-sessions-title">
      <h2 id="active-sessions-title" style={s.title}>{t('security.sessions')}</h2>
      <p style={s.desc}>{t('security.sessionsDesc')}</p>
      {error && <div style={s.err} role="alert">{error}</div>}
      {!sessions && !error && <div role="status">{t('security.loading')}</div>}
      {sessions && (
        <ul style={s.list}>
          {sessions.map((session) => {
            const device = deviceName(session);
            return (
              <li key={session.id} style={s.row}>
                <div>
                  <div>
                    <strong style={{ fontSize: 14 }}>{device}</strong>
                    {session.current && <span style={s.badge}>{t('security.thisDevice')}</span>}
                  </div>
                  <div style={s.meta}>{t('security.ip', { ip: session.ip_prefix || '—' })}</div>
                  <div style={s.meta}>
                    {t('security.created', { date: formatDate(session.created_at, i18n.language) })}
                    {' · '}
                    {t('security.lastActive', { date: formatDate(session.last_used_at, i18n.language) })}
                  </div>
                </div>
                <button
                  type="button"
                  style={s.btn}
                  disabled={busy}
                  onClick={() => handleRevoke(session)}
                  aria-label={t('security.signOutDevice', { device })}
                >
                  {t('security.signOut')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {sessions?.some((session) => !session.current) && (
        <button type="button" style={{ ...s.btn, marginTop: 16 }} disabled={busy} onClick={handleRevokeOthers}>
          {t('security.signOutOthers')}
        </button>
      )}
      {confirmDialog}
      {stepUpDialog}
    </section>
  );
}

export default function SecuritySettings() {
  return (
    <>
      <ActiveSessions />
      <TwoFactorAuth />
    </>
  );
}
