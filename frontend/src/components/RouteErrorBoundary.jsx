import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { captureException } from '../utils/sentry';
import { isChunkLoadError } from './ErrorBoundary';
import { safeSessionStorage } from '../utils/safeStorage';

// Scoped boundaries: a crash here stays inside the route or widget, so the Navbar
// keeps working. The app-level ErrorBoundary remains the last-resort fallback.
function componentNameFrom(errorInfo) {
  return errorInfo?.componentStack?.match(/at (\w+)/)?.[1] || 'unknown';
}

// One-time auto-reload guard for stale-deploy chunk failures. The flag lives in
// sessionStorage so a reload loop can never happen within the same tab session.
export const CHUNK_RELOAD_FLAG = 'route_error_boundary_chunk_reloaded';

function makeReferenceId() {
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `ERR-${Date.now().toString(36).toUpperCase()}-${rand}`;
}

class ScopedErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, referenceId: null, chunkReloading: false };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, errorInfo) {
    const { scope, name } = this.props;
    const referenceId = makeReferenceId();
    const chunkFailure = isChunkLoadError(error?.message);

    this.setState({ referenceId });

    captureException(error, {
      tags: {
        scope,
        [scope]: name,
        component: componentNameFrom(errorInfo),
        referenceId,
        chunkLoadFailure: chunkFailure,
      },
      extra: { componentStack: errorInfo?.componentStack, referenceId },
    });

    // Stale-deploy chunk failure: reload once, guarded by a sessionStorage flag.
    if (scope === 'route' && chunkFailure && !safeSessionStorage.get(CHUNK_RELOAD_FLAG)) {
      safeSessionStorage.set(CHUNK_RELOAD_FLAG, '1');
      this.setState({ chunkReloading: true });
      if (typeof window !== 'undefined' && window.location?.reload) {
        window.location.reload();
      }
    }
  }

  handleReset = () => {
    this.setState({ error: null, referenceId: null, chunkReloading: false });
  };

  render() {
    const { t, scope, children } = this.props;
    const { error, referenceId, chunkReloading } = this.state;
    if (!error) return children;

    if (scope === 'widget') {
      return (
        <p role="alert" style={styles.widget}>
          {t('errorBoundary.widgetBody')}
        </p>
      );
    }

    if (isChunkLoadError(error.message)) {
      return (
        <div role="alert" style={styles.route}>
          <h1 style={styles.title}>{t('errorBoundary.newVersionTitle')}</h1>
          <p style={styles.message}>
            {chunkReloading
              ? t('errorBoundary.newVersionReloading')
              : t('errorBoundary.newVersionBody')}
          </p>
          <div>
            <button type="button" style={styles.button} onClick={this.handleReload}>
              {t('errorBoundary.refresh')}
            </button>
            <Link to="/" style={styles.link}>{t('errorBoundary.goHome')}</Link>
          </div>
          {referenceId && (
            <p style={styles.reference}>{t('errorBoundary.referenceId', { id: referenceId })}</p>
          )}
        </div>
      );
    }

    return (
      <div role="alert" style={styles.route}>
        <h1 style={styles.title}>{t('errorBoundary.routeTitle')}</h1>
        <p style={styles.message}>{t('errorBoundary.routeBody')}</p>
        <div>
          <button type="button" style={styles.button} onClick={this.handleReset}>
            {t('errorBoundary.tryAgain')}
          </button>
          <Link to="/" style={styles.link}>{t('errorBoundary.goHome')}</Link>
        </div>
        {referenceId && (
          <p style={styles.reference}>{t('errorBoundary.referenceId', { id: referenceId })}</p>
        )}
      </div>
    );
  }

  handleReload = () => {
    if (typeof window !== 'undefined' && window.location?.reload) {
      window.location.reload();
    }
  };
}

// Resets on navigation: keyed by pathname (not search), so filter changes in the URL don't remount pages.
export function RouteErrorBoundary({ children }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const route = `/${pathname.split('/')[1] ?? ''}`;
  return (
    <ScopedErrorBoundary key={pathname} t={t} scope="route" name={route}>
      {children}
    </ScopedErrorBoundary>
  );
}

export function WidgetErrorBoundary({ name, children }) {
  const { t } = useTranslation();
  return (
    <ScopedErrorBoundary t={t} scope="widget" name={name}>
      {children}
    </ScopedErrorBoundary>
  );
}

const styles = {
  route: {
    padding: '40px 20px',
    textAlign: 'center',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  },
  title: { fontSize: 24, fontWeight: 700, color: '#2d2d2d', margin: '0 0 12px 0' },
  message: { fontSize: 15, color: '#555', margin: '0 0 20px 0', lineHeight: 1.5 },
  button: {
    background: '#2d6a4f',
    color: 'white',
    border: 'none',
    borderRadius: 8,
    padding: '12px 32px',
    fontSize: 14,
    fontWeight: 600,
    cursor: 'pointer',
    marginRight: 12,
  },
  link: { color: '#2d6a4f', fontWeight: 600, fontSize: 14 },
  reference: { fontSize: 12, color: '#888', marginTop: 16 },
  widget: { fontSize: 13, color: '#888', margin: '8px 0', fontStyle: 'italic' },
};
