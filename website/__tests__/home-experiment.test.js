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
    window, history: { replaceState: (_,__,href) => location.href = new URL(href,location).href }, Date: { now: () => now }, navigator: {}, location, Math: { random: () => random },
    localStorage: Object.assign(storage, {getItem: storage.get, setItem: storage.set}),
    document: { currentScript: { previousElementSibling: { dataset } } }, URLSearchParams
  };
  const html = prepare(read(page), page, 'coast-v1');
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    if (code.includes('window.mvHomeTest')) runInNewContext(code, context);
  }
  return {url: location.href, tag: dataset.tag, redirect: location.replace.mock.calls[0]?.[0], events: window.gm?.q.map(args => args[0]) || []};
}

it('leaves default builds unchanged and rejects unknown tests', () => {
  for (const page of pages) expect(prepare(read(page), page, '')).toEqual(read(page));
  expect(() => prepare(read('index.html'), 'index.html', 'typo')).toThrow();
});
it.each(['a','b'])('keeps cohort %s across languages, demo, installations and billing', arm => {
  const storage = new Map();
  const tag = 'site-coast-v2-' + arm;
  const entry = visit('de/faq/explorer-and-insights.html', storage, arm === 'a' ? 0 : 0.9,
    '/de/faq/explorer-and-insights.html?utm_source=news#inbox');
  if (arm === 'b') {
    expect(entry.redirect).toBe('/b/de/faq/explorer-and-insights.html?utm_source=news#inbox');
    expect(entry.events).toEqual([]);
  } else expect(entry.tag).toBe(tag);
  const demo = visit('demo/index.html',storage,0,'/demo/?lang=de#search');
  expect(demo.url).toBe('https://mailvaultapp.com/demo/?lang=de'+(arm==='b'?'&variant=b':'')+'#search');
  expect(demo.tag).toBe(tag);
  for (const page of ['index.html','fr/blog.html','ja/docs.html','ko/pricing.html','thank-you.html','billing-cancel.html','billing-success.html']) {
    const view = visit(page, storage, arm === 'a' ? 0.9 : 0);
    if (arm === 'b') {
      expect(view.redirect).toBe('/b/' + (page==='index.html'?'':page));
      expect(view.events).toEqual([]);
    } else {
      expect(view.tag).toBe(tag);
      expect(view.events).toEqual(page==='billing-success.html'?['checkout_return']:page==='billing-cancel.html'?[]:['experiment_view']);
    }
  }
  const install = visit('b/install.html',storage);
  if (arm === 'a') expect(install.redirect).toBe('/thank-you.html');
  else expect(install.tag).toBe(tag);
});

it.each(['de','fr','it','ja','ko','es','pt-br','zh'])('enrolls a fresh %s guide visit', language => {
  const page = language+'/guides/backup-email-linux.html';
  expect(visit(page).events).toEqual(['experiment_view']);
  expect(visit(page,new Map(),0.9).redirect).toBe('/b/'+page);
});

it('carries forward an existing arm and respects a saved language', () => {
  const saved = new Map([['home-coast-v1', JSON.stringify({arm:'b',last:1,until:experiment.end})]]);
  expect(visit('pricing.html', Object.assign(saved,{'mv-language':'de'})).redirect).toBe('/b/de/pricing.html');
  expect(visit('b/index.html',saved).tag).toBe('site-coast-v2-b');
  expect(visit('b/index.html',new Map(),0,'/b/?mv-preview=1').tag).toBeUndefined();
});

it('excludes opt-outs, transactional entries and stale returns', () => {
  const saved = new Map([['site-coast-v2', JSON.stringify({arm:'a',last:1,until:experiment.end})]]);
  expect(visit('billing-success.html',saved).tag).toBeUndefined();
  expect(visit('de/billing-success.html').tag).toBeUndefined();
  expect(visit('updates-confirm.html').tag).toBeUndefined();
  for (const path of ['/?gm-ignore=1','/?session_id=private','/?token=private']) {
    expect(visit('index.html',new Map(),0,path).tag).toBeUndefined();
  }
  for (const props of [{gm_ignore:'true'}, {'mv-ad-source':'off'}]) {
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

it('separates the original test and deduplicates repeated views per sitewide session', async () => {
  const events = {prepare: vi.fn(sql => ({
    get: () => ({ sessions: 4, enrolled: 2 }),
    all: (a,b) => {
      expect(sql).toContain('GROUP BY tag, session_id');
      return [{tag:a, exposed: a === experiment.tags[0] ? 2 : 6}];
    }
  }))};
  const html = await experiment.report(events, {execute:async()=>[[{tag:'home-coast-v1-a',payments:1}]]});
  expect(html).toContain('2 of 4 recorded sessions');
  const [sitewide, previous] = html.split('<details>');
  expect(sitewide).toContain('Exposed sessions</th><td>2</td>');
  expect(sitewide).toContain('Paid subscriptions</th><td>0 · 0.00%');
  expect(previous).toContain('Exposed sessions</th><td>6</td>');
  expect(previous).toContain('Paid subscriptions</th><td>1 · 16.67%');
});
