import { resolve } from 'node:path';

// Only the OS picker is simulated. Both tiers mount the same production entry.
export default {
  name: 'preview-mobile-shell',
  enforce: 'pre',
  resolveId(id) {
    if (id.endsWith('/ui/mail/MobileDefaultMail')) return resolve('prototypes/desktop/MobileDefaultMail.jsx');
  },
};
