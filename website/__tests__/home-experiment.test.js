import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { pages, prepare } from '../../scripts/prepare-home-test.mjs';

const read = page => readFileSync((page === 'demo/index.html' ? 'src/' : 'website/') + page, 'utf8');
import experiment from '../api/home-test.js';
function visit(page, storage = new Map(), random = 0, path = '/' + page, now = experiment.start + 3600000) {
  const location = Object.assign(new URL(path, 'https://mailvaultapp.com'), { replace: vi.fn() });
  const dataset = {};
  const window = {};
  const context = {
    window, Date: { now: () => now }, navigator: {}, location, Math: { random: () => random },
    localStorage: Object.assign(storage, {getItem: storage.get, setItem: storage.set}),
    document: { currentScript: { previousElementSibling: { dataset } } }, URLSearchParams
  };
  const html = prepare(read(page), page, 'coast-v1');
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    if (code.includes('window.mvHomeTest')) runInNewContext(code, context);
  }
  return {tag: dataset.tag, redirect: location.replace.mock.calls[0]?.[0], events: window.gm?.q.map(args => args[0]) || []};
}

it('leaves default builds unchanged and rejects unknown tests', () => {
  for (const page of pages) expect(prepare(read(page), page, '')).toEqual(read(page));
  expect(() => prepare(read('index.html'), 'index.html', 'typo')).toThrow();
});
it.each(['a','b'])('keeps cohort %s through demo, installer and checkout', arm => {
  const storage = new Map();
  const tag = 'home-coast-v1-' + arm;
  const entry = visit('index.html', storage, arm === 'a' ? 0 : 0.9, '/?utm_source=news#download');
  if (arm === 'b') {
    expect(entry.redirect).toBe('/b/?utm_source=news#download');
    expect(entry.events).toEqual([]);
    expect(visit('index.html', storage, 0).redirect).toBe('/b/');
  }
  const home = arm === 'a' ? entry : visit('b/index.html', storage);
  expect(home.tag).toBe(tag);
  expect(home.events).toEqual(['experiment_view']);
  for (const page of pages.slice(2)) {
    const view = visit(page, storage);
    if (arm === 'b' && page.startsWith('billing-')) {
      expect(view.redirect).toBe('/b/' + page);
      expect(view.events).toEqual([]);
      continue;
    }
    expect(view.tag).toBe(arm === 'a' && page.startsWith('b/') ? undefined : tag);
    expect(view.events).toEqual(page === 'billing-success.html' ? ['checkout_return'] : []);
  }
});
it('excludes direct previews, expired sessions, opt-outs, localized and special links', () => {
  expect(visit('b/index.html').tag).toBeUndefined();
  const saved = new Map([['home-coast-v1', JSON.stringify({arm:'a',last:1,until:experiment.end})]]);
  expect(visit('pricing.html', saved).tag).toBeUndefined();
  for (const path of ['/?gm-ignore=1','/?lang=de','/?session_id=private','/#existing-anchor']) {
    expect(visit('index.html',new Map(),0,path).tag).toBeUndefined();
  }
  for (const props of [{'mv-language':'de'}, {gm_ignore:'true'}, {'mv-ad-source':'off'}]) {
    expect(visit('index.html', Object.assign(new Map(), props)).tag).toBeUndefined();
  }
});

it('stops routing and tagging both arms at the fixed UTC cutoff', () => {
  const storage = new Map();
  expect(visit('index.html',storage,0.8,'/',experiment.start - 1).redirect).toBeUndefined();
  expect(visit('index.html',storage,0.8,'/',experiment.start).redirect).toBe('/b/');
  expect(visit('index.html',storage,0.8,'/',experiment.end).redirect).toBeUndefined();
  expect(visit('b/index.html',storage,0.8,'/b/',experiment.end).tag).toBeUndefined();
});

it('carries only valid cohorts through Stripe without changing the trial', async () => {
  const {webSessionParams} = await import('../api/web-billing.js');
  const clock = vi.spyOn(Date,'now').mockReturnValue(experiment.start);
  try {
    const params = home_test => webSessionParams({attribution:{home_test}, interval:'yearly',trialDays:14,successUrl:'https://mailvaultapp.com/'});
    for (const home_test of experiment.tags) {
      expect(params(home_test).metadata.home_test).toBe(home_test);
      expect(params(home_test).subscription_data).toEqual({trial_period_days:14,metadata:{home_test}});
    }
    expect(params('anything').metadata.home_test).toBeUndefined();
    clock.mockReturnValue(experiment.end);
    expect(params(experiment.tags[0]).metadata.home_test).toBeUndefined();
  } finally { clock.mockRestore(); }
});

it('separates free trial activation from a later positive invoice', async () => {
  const db = {execute:vi.fn()};
  const metadata = {source:'web',home_test:experiment.tags[1]};
  const invoice = amount_paid => ({type:'invoice.paid',data:{object:{amount_paid,parent:{subscription_details:{subscription:'sub_1',metadata}}}}});
  await experiment.recordOutcome(db,invoice(0));
  expect(db.execute).not.toHaveBeenCalled();
  await experiment.recordOutcome(db,{type:'checkout.session.completed',data:{object:{subscription:'sub_1',metadata}}});
  await experiment.recordOutcome(db,invoice(1200));
  expect(db.execute.mock.calls.map(c=>c[1])).toEqual([['sub_1',metadata.home_test,1,0],['sub_1',metadata.home_test,0,1]]);
});
