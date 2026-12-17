import { resolve } from 'node:path';
import desktop from './vite.config.js';
import { phoneConfig } from './vite.mobile.config.js';

export default ({ mode }) => {
  if (!['desktop', 'mobile'].includes(mode)) throw new Error('Choose desktop or mobile');
  const app = mode === 'mobile' ? phoneConfig : desktop;
  return { ...app, build: { ...app.build, outDir: resolve('target/aria-preview', mode) } };
};
