/**
 * Build-time flags injected via Vite env vars.
 *
 * MAS builds set `VITE_MV_APPSTORE=1` before running `vite build`.
 * Used to gate Sparkle UI and adjust copy; who sells Premium is `storeSells`.
 */
export const IS_APPSTORE_BUILD = import.meta.env.VITE_MV_APPSTORE === '1';

/**
 * An app store sells Premium in this build (the App Store build, the phone): no screen of it names
 * the website's prices, every Premium button leads to Settings > Billing.
 */
export const storeSells = () => IS_APPSTORE_BUILD || !!import.meta.env.ARIA_PHONE;

/** A build a store sells has no free version: without a subscription it shows only how to get one
 * (components/SubscriptionGate.jsx). The website's own builds keep theirs. A perf-gate build (never shipped: scripts/mobile-run.sh) opens, so the
 * simulator scripts and the store screenshots reach the app. */
export const storeLocks = () => storeSells() && import.meta.env.MV_PERF_GATE !== '1';
