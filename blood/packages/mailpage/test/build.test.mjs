// mailPage.build in an engine with no DOM, no crypto and no console: what JavaScriptCore gives.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';

const at = (p) => new URL(`../${p}`, import.meta.url);
const source = readFileSync(at('dist/mailpage.js'), 'utf8');
const bare = vm.createContext(Object.create(null));
vm.runInContext(source, bare);
const { mailPage } = { mailPage: vm.runInContext('mailPage', bare) };
const NONCE = 'abcdefghijklmnopqrstuv';
const build = (html, more = {}) => mailPage.build({ html, nonce: NONCE, ...more });
const policy = (page) => page.match(/Content-Security-Policy" content="([^"]*)"/)[1];

test('builds every sample without a DOM', () => {
  for (const f of readdirSync(at('samples'))) {
    const page = build(readFileSync(at(`samples/${f}`), 'utf8'), { theme: 'dark' });
    assert.match(page, /^<!DOCTYPE html>/, f);
  }
});

test('the policy comes first in the head and lets nothing in by default', () => {
  const page = build('<p>hi</p>');
  assert.match(page, /<head>\s*<meta http-equiv="Content-Security-Policy"/);
  const p = policy(page);
  for (const rule of ["default-src 'none'", `script-src 'nonce-${NONCE}'`, "frame-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(p.includes(rule), rule);
  assert.doesNotMatch(p, /https?:|script-src[^;]*unsafe/);
});

test('external opens pictures over https and still no script, sheet, font or media', () => {
  const p = policy(build('<p>hi</p>', { external: true }));
  assert.match(p, /img-src [^;]*https:/);
  for (const d of ['script-src', 'style-src', 'font-src', 'media-src']) assert.doesNotMatch(p.match(new RegExp(`${d} [^;]*`))[0], /https/);
  // Only a real true opens it.
  assert.doesNotMatch(policy(build('x', { external: 'false' })), /https/);
});

test('refuses a nonce that could end the policy, and a missing one where none can be made', () => {
  assert.throws(() => build('x', { nonce: "a' 'unsafe-inline" }), /nonce/);
  assert.throws(() => build('x', { nonce: 'short' }), /nonce/);
  assert.throws(() => mailPage.build({ html: 'x' }), /nonce/);
});

test('makes a fresh nonce where the engine has crypto', () => {
  const rich = vm.createContext({ crypto: globalThis.crypto, Uint8Array });
  vm.runInContext(source, rich);
  const one = () => policy(vm.runInContext('mailPage.build({html:"x"})', rich));
  assert.notEqual(one(), one());
});

test('metas, links and the mail\'s scripts get nothing', () => {
  const page = build(readFileSync(at('samples/hostile.html'), 'utf8'));
  const body = page.slice(page.indexOf('<body>'));
  assert.doesNotMatch(body, /<(?:meta|link)[\s/>]/i);
  assert.ok(!body.includes(NONCE));
});

test('labels cannot end the script', () => {
  const page = build('<p>x</p>', { labels: { showQuote: '</script><img src=x>' } });
  assert.ok(!page.includes('</script><img'));
});

test('palette is a name or two colours; anything else is refused', () => {
  assert.ok(build('x', { theme: 'dark', palette: 'teal' }).includes('#0a1517'));
  assert.ok(build('x', { theme: 'dark', palette: { background: '#102030', text: '#ffeedd' } }).includes('#102030'));
  assert.throws(() => build('x', { theme: 'dark', palette: { background: 'red;}', text: '#fff' } }), /palette/);
});

test('window units become fixed lengths, words about them stay', () => {
  const page = build('<style>.a{min-height:100vh}</style><div style="height:calc(50vh - 2px)">about 100vh</div>');
  assert.ok(page.includes('.a{min-height:100px}'));
  assert.ok(page.includes('height:calc(50px - 2px)'));
  assert.ok(page.includes('>about 100vh<'));
});

test('empty and missing html still give a page', () => {
  assert.match(build(''), /<body><\/body>/);
  assert.match(build(undefined), /<body><\/body>/);
});
