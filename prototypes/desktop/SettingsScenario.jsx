import React, { useState } from 'react';

// Let the same settings views display alternative responses without changing
// local records, granting actual permissions or contacting a network service.
export function SettingsScenario({ label, onRetry, children }) {
  const [mode, setMode] = useState('sample');
  const retry = async () => {
    setMode('loading');
    try {
      await onRetry();
      setMode('sample');
    } catch {
      setMode('error');
    }
  };
  return (
    <>
      <div className="flex items-center flex-wrap justify-between gap-2 mb-3 text-xs text-mail-text-muted">
        <span>{label}</span>
        <label className="inline-flex items-center gap-2">
          Preview
          <select
            className="rounded-lg px-2 py-1 bg-mail-bg text-mail-text border border-mail-border"
            aria-label="Preview state"
            value={mode}
            onChange={(event) => setMode(event.target.value)}
          >
            <option value="sample">Sample data</option>
            <option value="empty">Empty</option>
            <option value="loading">Loading</option>
            <option value="permission">Permission denied</option>
            <option value="error">Unavailable</option>
          </select>
        </label>
      </div>
      {mode === 'sample' || mode === 'empty' ? (
        children(mode === 'empty')
      ) : (
        <section className="settings-section flex items-center justify-between flex-wrap gap-3 text-sm text-mail-text">
          {mode === 'loading' ? (
            <p role="status">Loading…</p>
          ) : (
            <>
              <p role="alert">
                {mode === 'permission'
                  ? 'Access to this sample was denied.'
                  : 'The sample service is unavailable.'}
              </p>
              <button type="button" className="text-mail-accent-text font-medium p-2" onClick={retry}>
                Try again
              </button>
            </>
          )}
        </section>
      )}
    </>
  );
}
