import { appLink } from './appLink.js';
import { SITE_DIRS } from './faqUrl.js';

/** The website's section about a Premium feature (data/premiumFeatures.js). A page of its own with
 * no price and no way to buy (website/i18n/premium-pages.mjs), so the store builds may link to it. */
export const premiumFeatureUrl = (id, locale) => appLink(`https://mailvaultapp.com/premium/${SITE_DIRS[locale] || 'en'}.html#premium-${id}`, 'premium_list');
