import React from 'react';
import { t } from '../i18n/index.js';
import { MAIL_DARK_BG, MAIL_DARK_TEXT } from '../utils/mailChrome';

// The wordmark, not copy: never translated.
const BRAND = ['Mail', 'Vault'];

/**
 * The window's last-resort boundary (main.jsx): a React render that throws
 * lands here instead of a blank window.
 *
 * The error text and its stack show in development builds only. A production
 * build shows catalog text and the Reload action, never exception text, stack
 * frames or component state (CASA 4.1.4 / 6.2.1); the full error still goes
 * to the log through `console.error`.
 *
 * `verbose` defaults to `import.meta.env.DEV`, read at render so a test can
 * stub it; `onCaught` runs once an error is caught (main.jsx dismisses the
 * splash with it).
 */
export class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null, stack: '' };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[ErrorBoundary] React rendering failed:', error, errorInfo);
    if (this.verbose()) this.setState({ stack: error?.stack || errorInfo?.componentStack || '' });
    this.props.onCaught?.();
  }

  verbose() {
    return this.props.verbose ?? Boolean(import.meta.env.DEV);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    const verbose = this.verbose();
    return (
      <div
        role="alert"
        style={{
          height: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: MAIL_DARK_BG,
          color: MAIL_DARK_TEXT,
          fontFamily: "'Instrument Sans', system-ui, sans-serif",
          padding: '2rem',
          textAlign: 'center',
        }}
      >
        <div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: 700, marginBottom: '1rem' }}>
            <span style={{ color: '#6366f1' }}>{BRAND[0]}</span>{BRAND[1]}
          </h1>
          <p style={{ color: '#71717a', marginBottom: '1rem', maxWidth: '500px' }}>{t('chunkError.appFailed')}</p>
          {verbose && (
            <p
              data-testid="error-boundary-detail"
              style={{ color: '#71717a', fontSize: '0.75rem', fontFamily: 'monospace', maxWidth: '500px', wordBreak: 'break-word' }}
            >
              {String(this.state.error)}
            </p>
          )}
          {verbose && this.state.stack && (
            <pre
              data-testid="error-boundary-stack"
              style={{ color: '#52525b', fontSize: '0.65rem', fontFamily: 'monospace', maxWidth: '500px', wordBreak: 'break-word', whiteSpace: 'pre-wrap', textAlign: 'left', marginTop: '0.75rem', maxHeight: '200px', overflow: 'auto', background: '#18181b', padding: '0.75rem', borderRadius: '0.5rem' }}
            >
              {this.state.stack}
            </pre>
          )}
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: '1rem',
              padding: '0.5rem 1.5rem',
              background: '#6366f1',
              color: 'white',
              border: 'none',
              borderRadius: '0.5rem',
              cursor: 'pointer',
              fontSize: '0.875rem',
            }}
          >
            {t('chunkError.reload')}
          </button>
        </div>
      </div>
    );
  }
}
