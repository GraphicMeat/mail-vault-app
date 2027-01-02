// Writes sampled_tests.blood: MailVault's movement as the real framer-motion and Chromium give it.
// NODE_PATH=<where playwright is> node sample.cjs <MailVault's source> (only when the app's movement changes)
const { chromium } = require('playwright');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const app = process.argv[2];
const num = n => { const s = String(Number(n.toFixed(5)) || 0); return /[.]/.test(s) ? s : s + '.0'; };
const list = rows => rows.map(r => `    (${r.map(num).join(', ')}),`).join('\n');
const POINTS = 20;

async function springs() {
  const framer = (await import(join(app, 'node_modules/framer-motion/dist/es/animation/generators/spring/index.mjs'))).spring;
  const dom = (await import(join(app, 'node_modules/motion-dom/dist/es/index.mjs'))).spring;
  const cases = [
    ['POP', framer, 0.95, 1, 0, { stiffness: 550, damping: 30, restSpeed: 10 }],
    ['POP_WIDE', framer, 0, 100, 0, { stiffness: 550, damping: 30, restSpeed: 10 }],
    ['SLIDE', framer, 100, 0, 0, { stiffness: 500, damping: 25, restSpeed: 10 }],
    ['BAR', framer, 80, 0, 0, { stiffness: 300, damping: 25 }],
    ['BAR_FADE', framer, 0, 1, 0, { stiffness: 300, damping: 25 }],
    ['NOTE', dom, 0, 76, 0, { stiffness: 300, damping: 40 }],
    // Turned around while it still moves the other way.
    ['BACK', framer, 30, 100, -900, { stiffness: 500, damping: 25, restSpeed: 10 }],
  ];
  return cases.map(([name, make, from, to, velocity, o]) => {
    const s = make({ keyframes: [from, to], velocity, ...o });
    let end = 1; while (!s.next(end).done) end++;
    const rows = Array.from({ length: POINTS }, (_, i) => { const ms = Math.round(end * (i + 1) / POINTS); return [ms, s.next(ms).value]; });
    return `/// ${from} to ${to}, done after ${end} ms.\npriv const ${name}_SEEN: [(f32, f32); ${POINTS}] = [\n${list(rows)}\n]`;
  });
}

async function browser() {
  const config = (await import(join(app, 'tailwind.config.js'))).default.theme.extend;
  const tailwind = require(join(app, 'node_modules/tailwindcss/defaultTheme.js'));
  const frames = (name, f) => `@keyframes ${name} {${Object.entries(f).map(([k, v]) => `${k} {${Object.entries(v).map(([p, x]) => `${p.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}: ${x}`).join(';')}}`).join('\n')}}`;
  const all = { ...tailwind.keyframes, ...config.keyframes }, how = { ...tailwind.animation, ...config.animation };
  const utilities = ['spin', 'pulse', 'pulse-soft', 'nudge'].map(n => `${frames(n, all[n])}\n.animate-${n} {animation: ${how[n]}}`).join('\n');
  const styles = ['app-main.css', 'sidebar-navigation.css'].map(f => readFileSync(join(app, 'src/styles', f), 'utf8')).join('\n');
  const b = await chromium.launch();
  const page = await b.newPage();
  await page.setContent(`<style>${utilities}\n${styles}</style><div id="root"></div>`);
  const look = (cls, parent = '') => page.evaluate(([cls, parent, points]) => {
    document.getElementById('root').innerHTML = `<div ${parent}><div class="${cls}" style="width:100px;height:100px;--mail-warning:rgb(0,0,0)"></div></div>`;
    const el = document.querySelector('#root div div'), a = el.getAnimations()[0], t = a.effect.getTiming();
    a.pause();
    const ms = t.duration * (t.iterations === Infinity ? 1 : t.iterations);
    return Array.from({ length: points }, (_, i) => {
      a.currentTime = ms * (i + 0.5) / points;
      const s = getComputedStyle(el), m = new DOMMatrix(s.transform);
      // The ring: how far it is spread, of 3 px.
      const ring = s.boxShadow === 'none' ? 0 : parseFloat(s.boxShadow.split('px')[3]) / 3;
      return [ms * (i + 0.5) / points, m.e, Math.hypot(m.a, m.b), Math.atan2(m.b, m.a) * 180 / Math.PI, parseFloat(s.opacity), ring];
    });
  }, [cls, parent, POINTS]);
  const out = [];
  for (const [name, cls, parent] of [['NUDGE', 'animate-nudge'], ['FLASH', 'folder-flash'], ['LANDED', 'op-landed'], ['CUSTODY', 'custody-glyph', 'data-landed'], ['SPIN', 'animate-spin'], ['PULSE', 'animate-pulse'], ['PULSE_SOFT', 'animate-pulse-soft']])
    out.push(`/// ms, x, scale, degrees, opacity, ring (.${cls})\npriv const ${name}_SEEN: [(f32, f32, f32, f32, f32, f32); ${POINTS}] = [\n${list(await look(cls, parent))}\n]`);
  const curves = { ARRIVE: 'var(--mv-ease)', CHANGE: 'var(--mv-ease-state)', IN_OUT: 'ease-in-out', OUT: 'ease-out', PLAIN: 'cubic-bezier(0.25, 0.1, 0.35, 1)', PULSE_CURVE: 'cubic-bezier(0.4, 0, 0.6, 1)' };
  for (const [name, ease] of Object.entries(curves)) {
    const rows = await page.evaluate(([ease, points]) => {
      document.getElementById('root').innerHTML = `<style>@keyframes go {from {opacity: 0} to {opacity: 1}}</style><div style="animation: go 1000ms ${ease} both"></div>`;
      const el = document.querySelector('#root div'), a = el.getAnimations()[0];
      a.pause();
      return Array.from({ length: points }, (_, i) => { a.currentTime = 1000 * (i + 0.5) / points; return [(i + 0.5) / points, parseFloat(getComputedStyle(el).opacity)]; });
    }, [ease, POINTS]);
    out.push(`/// ${ease}\npriv const ${name}_SEEN: [(f32, f32); ${POINTS}] = [\n${list(rows)}\n]`);
  }
  const ladder = await page.evaluate(() => ['press', 'feedback', 'state', 'transition', 'handoff'].map(n => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--mv-' + n))));
  out.push(`/// --mv-press, feedback, state, transition, handoff, and Tailwind's own, in ms.\npriv const TIMES_SEEN: [u32; 6] = [${[...ladder, parseFloat(tailwind.transitionDuration.DEFAULT)].join(', ')}]`);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const slow = [];
  for (const cls of ['animate-spin', 'animate-pulse', 'animate-pulse-soft', 'animate-nudge']) slow.push(await page.evaluate(cls => {
    document.getElementById('root').innerHTML = `<div class="${cls}"></div>`;
    const s = getComputedStyle(document.querySelector('#root div'));
    return parseFloat(s.animationDuration) * 1000;
  }, cls));
  out.push(`/// With Reduce Motion: a turn, a pulse, a soft pulse and the nudge, in ms.\npriv const REDUCED_SEEN: [f32; 4] = [${slow.map(num).join(', ')}]`);
  await b.close();
  return out;
}

(async () => {
  const parts = [...await springs(), ...await browser()];
  writeFileSync(join(__dirname, 'sampled_tests.blood'), `/// Written by sample.cjs from the real framer-motion and Chromium. Do not edit.\nnamespace motions\n\n${parts.join('\n\n')}\n`);
})();
