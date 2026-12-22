// A social export's body starts at the card's own edge, in Chromium and WebKit: a strip left beside
// it shows the card's white next to a dark mail. `node tests/e2e/social-card.mjs [chromium|webkit]`
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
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
  // Quoted text folded as in the reader: its mark is drawn, and takes the mail's theme.
  for (const mail of ['light', 'dark']) {
    const seen = await page.evaluate(async (mail) => {
      const { prepareSocialMessage } = await import('/src/services/export/exportService.js');
      const { renderSocialCard } = await import('/src/services/export/social/renderSocialCard.js');
      const message = {
        uid: 1, subject: 'Hi', from: { address: 'a@example.com' }, to: [], date: new Date(0),
        html: `<div>New words</div><div class="gmail_quote"><div class="gmail_attr">On Monday Ann wrote:</div><blockquote>${'<p>Old words</p>'.repeat(20)}</blockquote></div>`,
      };
      const card = async (foldQuotes) => {
        const { body } = await prepareSocialMessage(message, { mirror: false, foldQuotes });
        return renderSocialCard({ message, bodyHtml: body, appearance: mail, mail, palette: 'graphite', width: 820 });
      };
      const [whole, folded] = [await card(false), await card(true)];
      // Pixels at the light mark's own fill, #f3f4f6.
      const { data } = folded.getContext('2d').getImageData(0, 0, folded.width, folded.height);
      let fill = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - 243) < 2 && Math.abs(data[i + 1] - 244) < 2 && Math.abs(data[i + 2] - 246) < 2) fill++;
      return { whole: whole.height, folded: folded.height, fill, png: folded.toDataURL('image/png') };
    }, mail);
    if (process.env.MV_SHOTS) {
      await mkdir(process.env.MV_SHOTS, { recursive: true });
      await writeFile(`${process.env.MV_SHOTS}/folded-${engine}-${mail}.png`, Buffer.from(seen.png.split(',')[1], 'base64'));
    }
    assert(seen.folded < seen.whole - 400, `${engine}: a folded ${mail} card keeps its quote (${seen.folded} of ${seen.whole})`);
    assert.equal(seen.fill > 300, mail === 'light', `${engine}: the fold mark of a ${mail} card has the wrong fill (${seen.fill})`);
  }
  console.log('Passed social card', engine);
} finally {
  await browser?.close();
  await server.close();
}
