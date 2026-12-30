// Allow notification changes to be exercised from the same settings screen.
// Keeping the dialog mounted also preserves its in-memory notification log.
export default {
  name: 'desktop-sample-delivery',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/settings/views/NotificationsView.jsx')) return;
    // Beside the log, not in it: the phone has no log.
    const log = "{decisionLog && <div className=\"settings-section\"";
    if (!code.includes(log)) this.error('The notification log controls changed.');
    return code.replace(
      log,
      `<button type="button" className="lab-action mb-3" data-testid="try-delivery"
          onClick={() => window.dispatchEvent(new CustomEvent('demo-tests',{detail:'alerts'}))}>
          Test email delivery
        </button>
        ` + log,
    );
  },
};
