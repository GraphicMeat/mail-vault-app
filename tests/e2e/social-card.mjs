// A social export's body starts at the card's own edge, in Chromium and WebKit: a strip left beside
// it shows the card's white next to a dark mail. `node tests/e2e/social-card.mjs [chromium|webkit]`
import assert from 'node:assert/strict';
import * as playwright from 'playwright';
import { createServer } from 'vite';

const engine = process.argv[2] || 'chromium';
const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await playwright[engine].launch();
  const page = await browser.newPage();
  await page.route('**/social-card-blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto(new URL('social-card-blank', server.resolvedUrls.local[0]).href);
  for (const mail of ['light', 'dark']) {
    const seen = await page.evaluate(async (mail) => {
      const { renderSocialCard } = await import('/src/services/export/social/renderSocialCard.js');
      const canvas = await renderSocialCard({
        message: { subject: 'Hi', from: { address: 'a@example.com' }, to: [], date: new Date(0) },
        // The mail's own 6px edges: where they land is where the body landed.
        bodyHtml: `<style>.mv-body { border: solid #f00; border-width: 0 6px }</style><p>${'A line of text. '.repeat(60)}</p>`,
        appearance: 'light', mail, palette: 'graphite', width: 820,
      });
      const y = canvas.height - 40;
      const red = (x) => { const [r, g, b, a] = canvas.getContext('2d').getImageData(x, y, 1, 1).data; return a === 255 && r > 120 && g < 70 && b < 70; };
      return { left: red(4), right: red(canvas.width - 5) };
    }, mail);
    assert.deepEqual(seen, { left: true, right: true }, `${engine}: a ${mail} body does not reach the card's edges`);
  }
  console.log('Passed social card', engine);
} finally {
  await browser?.close();
  await server.close();
}
