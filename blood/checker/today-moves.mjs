// Follows today's movements and writes data/moves.json: one value every 16 ms of the movement's own time.
// Nothing is waited for: Chromium's clock is a made-up one, stepped by hand.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, NOW, open } from './lib/browser.mjs';

const STEP = 16; // One frame: Playwright's clock draws that often.
// Runs in the page: every browser-made animation at `t`, then the values.
function valuesAt({ t, root, pseudo, read }) {
  for (const a of document.getAnimations()) {
    if (a.__from === undefined) { a.pause(); a.__from = t; }
    const end = a.effect.getComputedTiming().endTime;
    if (a.__from + end > t) a.currentTime = t - a.__from; else if (a.playState !== 'finished') a.finish();
  }
  const el = document.querySelector(root);
  if (!el) return null;
  const st = getComputedStyle(el, pseudo), m = new DOMMatrix(st.transform === 'none' ? '' : st.transform);
  const all = { opacity: +st.opacity, scale: m.a, x: m.e, y: m.f, width: parseFloat(st.width), strokeDasharray: parseFloat(st.strokeDasharray) };
  return read.map(name => all[name]);
}

export async function follow({ page }, name) {
  const how = await page.evaluate(n => window.move(n), name);
  // Its rest must be known to the browser before it can move away from it, and it starts on a frame.
  await page.evaluate(valuesAt, { t: 0, ...how });
  await page.clock.runFor(208);
  await page.clock.runFor(STEP - (await page.evaluate(() => Math.round(performance.now()))) % STEP);
  await page.evaluate(() => window.go());
  const rows = [];
  for (let t = 0; t <= 1500; t += STEP) {
    if (t) await page.clock.runFor(STEP);
    const now = await page.evaluate(valuesAt, { t, ...how });
    if (!now) break;
    rows.push(now);
    const still = rows.slice(-15);
    if (still.length === 15 && still.every(r => r.every((v, i) => Math.abs(v - now[i]) < 1e-5))) break;
  }
  const round = v => Math.round(v * 1e4) / 1e4;
  // The last, unchanging stretch says nothing.
  while (rows.length > 2 && rows.at(-1).every((v, i) => round(v) === round(rows.at(-2)[i]))) rows.pop();
  return { step: STEP, ...Object.fromEntries(how.read.map((n, i) => [n === 'strokeDasharray' ? 'share' : n, rows.map(r => round(r[i]))])) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  build();
  const tab = await open();
  try {
    await tab.page.clock.install({ time: NOW });
    await tab.page.goto(`${tab.url}/gallery.html`);
    await tab.page.clock.pauseAt(new Date(NOW.getTime() + 60_000));
    const out = {};
    for (const name of await tab.page.evaluate(() => window.moves())) out[name] = await follow(tab, name);
    const text = '{\n' + Object.entries(out).map(([n, m]) => `  ${JSON.stringify(n)}: {${Object.entries(m).map(([k, v]) => `\n    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',')}}`).join(',\n') + '\n}\n';
    writeFileSync(new URL('data/moves.json', import.meta.url), text);
    console.log(Object.entries(out).map(([n, m]) => `${n}: ${Object.values(m)[1].length * STEP} ms`).join('\n'));
  } finally { await tab.close(); }
}
