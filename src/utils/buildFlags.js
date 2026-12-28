/**
 * Build-time flags injected via Vite env vars.
 *
 * MAS builds set `VITE_MV_APPSTORE=1` before running `vite build`.
 * Used to gate Sparkle UI, show IAP paywalls, and adjust copy.
 */
export const IS_APPSTORE_BUILD = import.meta.env.VITE_MV_APPSTORE === '1';

/**
 * An app store sells Premium in this build (the App Store build, the phone): no screen of it names
 * the website's prices, every Premium button leads to Settings > Billing.
 */
export const storeSells = () => IS_APPSTORE_BUILD || !!import.meta.env.ARIA_PHONE;

/** Product identifier for the backups in-app purchase (must match App Store Connect). */
export const IAP_PRODUCT_BACKUPS = 'com.mailvault.app.backups';
