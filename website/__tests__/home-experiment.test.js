import { expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { prepare } from '../../scripts/prepare-home-test.mjs';
import delivery from '../api/site-delivery.js';
import experiment from '../api/home-test.js';

const read = page => readFileSync('website/'+page,'utf8');
const store = () => {
  const values = new Map();
  return {metaGet:k=>values.get(k),metaSet:(k,v)=>values.set(k,v)};
};

it('leaves default builds unchanged and rejects unknown tests', () => {
  expect(prepare(read('index.html'),'index.html','')).toBe(read('index.html'));
  expect(()=>prepare(read('index.html'),'index.html','typo')).toThrow();
});

it('shuffles balanced blocks and retains the remaining choices across restarts', () => {
  const db = store();
  const sequence = Array.from({length:40},()=>delivery.allocate(db));
  for (let i=0;i<40;i+=4) expect(sequence.slice(i,i+4).sort().join('')).toBe('aabb');
  expect(JSON.parse(db.metaGet(experiment.counterKey))).toEqual({a:20,b:20,pool:[]});
});

it('uses only paired public files, including localized and B-only routes', () => {
  const pages=delivery.routes(['b/de/guides.html','b/de/blog-topics.html','b/de/faq.html','b/404.html','b/updates-confirm.html']);
  expect(pages.get('/de/guides.html').a).toBe('de/docs.html');
  expect(pages.get('/b/de/blog-topics.html').a).toBe('de/blog.html');
  expect(pages.get('/de/faq.html')).toEqual({a:'de/faq.html',b:'b/de/faq.html'});
  expect(pages.get('/demo/index.html').b).toBe('demo/index.html');
  expect(pages.has('/404.html')).toBe(false);
  expect(pages.has('/updates-confirm.html')).toBe(false);
  expect(()=>delivery.routes(['b/../api/server.html'])).toThrow();
});

it('serves sticky private HTML with no redirect and bypasses ineligible requests', async () => {
  const clock=vi.spyOn(Date,'now').mockReturnValue(experiment.start);
  const root=mkdtempSync(join(tmpdir(),'mv-delivery-'));
  try {
    mkdirSync(join(root,'b'));
    writeFileSync(join(root,'b/site-test.json'),JSON.stringify(['b/index.html','b/billing-success.html']));
    for(const f of ['index.html','b/index.html']) writeFileSync(join(root,f),read(f));
    const counters=store();
    const serve=delivery.delivery({store:counters,auth:{isOwner:()=>false}},root);
    const get=(url='/',headers={})=>new Promise(resolve=>{
      const result={status:200};
      serve({path:url.split('?')[0],originalUrl:url,method:'GET',headers:{'user-agent':'Mozilla/5.0',...headers}},
        {set(k,v){result[k]=v},status(n){result.status=n;return this},end(body){resolve({...result,body})}});
    });
    const first=await get();
    expect(first.status).toBe(200);
    expect(first['Cache-Control']).toBe('private, no-store');
    expect(first['Set-Cookie']).toMatch(/^__Host-mv-site-v3=[ab]; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
    expect((await get('/',{cookie:first['Set-Cookie'].split(';')[0]})).body).toBe(first.body.replace('"experiment_view","other"', '"experiment_view","returning"'));
    expect((await get('/',{'sec-fetch-mode':'navigate','sec-fetch-dest':'document'})).body).toContain('"experiment_view","navigation"');
    expect((await get('/',{accept:'text/html'})).body).toContain('"experiment_view","html"');
    expect((await get('/install.html')).status).toBe(204);
    for(const arm of ['a','b']){
      const response=await get('/',{cookie:'__Host-mv-site-v3='+arm});
      expect(response.body).toContain('site-coast-v3-'+arm);
      expect(response.body).not.toContain('location.replace(');
      expect(response['Set-Cookie']).toBeUndefined();
      if(arm==='b')expect(response.body).toContain('src="/b/inbox.webp"');
    }
    for(const url of ['/billing-success.html','/?gm-ignore=1','/?token=private','/no-such.html'])expect((await get(url)).status).toBe(204);
    for(const headers of [{'sec-gpc':'1'},{dnt:'1'},{purpose:'prefetch'},{'user-agent':'Googlebot'}])expect((await get('/',headers)).status).toBe(204);
    const preview=await get('/?mv-preview=b');
    expect(preview['Set-Cookie']).toBeUndefined();
    expect(preview.body).toContain('data-variant="b"');
    expect(preview.body).not.toContain('site-coast-v3-b');
    const {a,b}=JSON.parse(counters.metaGet(experiment.counterKey)).diagnostics;
    for(const [key,n] of Object.entries({navigation:1,html:1,other:2,fallback:1})){
      expect((a[key]||0)+(b[key]||0)).toBe(n);
    }
    clock.mockReturnValue(experiment.end);
    expect((await get()).status).toBe(204);
  } finally {clock.mockRestore();rmSync(root,{recursive:true,force:true});}
});

it('sends exposure immediately with just the pathname and honors browser opt-outs', async () => {
  const html=delivery.prepare(read('b/index.html'),'b/index.html','b',true,'navigation');
  const code=html.match(/<script>(\(function boot[\s\S]*?)<\/script>/)[1];
  const sendBeacon=vi.fn(()=>true);
  for(const localStorage of [{},{gm_ignore:'true'},{'mv-ad-source':'off'}]){
    runInNewContext(code,{window:{},navigator:{sendBeacon},Blob,location:new URL('https://mailvaultapp.com/?secret=hidden'),localStorage});
  }
  expect(sendBeacon).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await sendBeacon.mock.calls[0][1].text())).toEqual({v:1,s:'mailvault',g:experiment.tags[1],e:[{t:'custom',n:'experiment_view',p:'/',pr:{delivery:'navigation'}}]});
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
    get: () => ({ total: 5, sessions: 4, enrolled: 2 }),
    all: (a,b) => {
      expect(sql).toContain('GROUP BY tag, session_id');
      return [{tag:a, exposed: a === experiment.tags[0] ? 2 : 6}];
    }
  }))};
  const html = await experiment.report(events, {execute:async()=>[[{tag:'home-coast-v1-a',payments:1}]]});
  expect(html).toContain('2 of 4 recorded sessions');
  const [sitewide, , previous] = html.split('<details>');
  expect(sitewide).toContain('Exposed sessions</th><td>2</td>');
  expect(sitewide).toContain('Paid subscriptions</th><td>0 · 0.00%');
  expect(previous).toContain('Exposed sessions</th><td>6</td>');
  expect(previous).toContain('Paid subscriptions</th><td>1 · 16.67%');
});

it('separates activity, qualifying sessions and new view beacons across rollout', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE meta(key,val);
      CREATE TABLE events(site_id,ts,session_id,tag,path,type,name,props_json);`);
    const t = experiment.start + 1000;
    db.prepare('INSERT INTO meta VALUES (?,?)').run(experiment.counterKey,JSON.stringify({
      started:experiment.start,a:100,b:100,diagnostics:{started:t,a:{navigation:2},b:{other:3}}
    }));
    const add = db.prepare("INSERT INTO events VALUES ('mailvault',?,?,?,'/',?,?,?)");
    const [a,b] = experiment.tags;
    add.run(t-1,1,a,'custom','experiment_view','{"delivery":"navigation"}');
    add.run(t,1,a,'custom','experiment_view','{"delivery":"navigation"}');
    add.run(t,1,a,'custom','experiment_view','{"delivery":"returning"}');
    add.run(t,2,b,'duration',null,null);
    add.run(t,3,'old','pageview',null,null);
    add.run(t,4,b,'custom','experiment_view','invalid');
    const html = await experiment.report(db,{execute:async()=>[[]]});
    expect(html).toContain('2 of 3 recorded sessions');
    expect(html).toContain('<b>4</b>Any activity');
    expect(html).toContain('<b>1</b>Other events only');
    expect(html).toContain('1 / 2 · 50.0%');
    expect(html).toContain('0 / 3 · 0.0%');
    expect(html).toContain('existing test cookie · A 1 · B 0');
  } finally { db.close(); }
});

it('links the live website to verified paid invoices without counting trials or other sites', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const revenue = require('../api/web-revenue');
  const db = new DatabaseSync(':memory:');
  const tracker = { store:{db}, captureAttribution:()=>({sessionId:'visit',tag:experiment.rollout}),recordSale:vi.fn() };
  try {
    const clock = vi.spyOn(Date,'now').mockReturnValue(experiment.end+1);
    const params = require('../api/web-billing').webSessionParams({
      attribution:{home_test:experiment.rollout}, checkoutFields:()=>revenue.checkoutFields(tracker,{}),
      interval:'yearly',trialDays:14,successUrl:'https://mailvaultapp.com/'
    });
    clock.mockRestore();
    const metadata = params.subscription_data.metadata;
    expect(metadata.home_test).toBe(experiment.rollout);
    expect(metadata.meatlytics_id).toMatch(/^[a-f0-9]{48}$/);
    const invoice = {id:'in_1',currency:'eur',amount_paid:0,parent:{subscription_details:{subscription:'sub_1',metadata}}};
    const event = {type:'invoice.paid',livemode:true,created:123,data:{object:invoice}};
    revenue.recordInvoice(tracker,event);
    invoice.amount_paid = 1200;
    revenue.recordInvoice(tracker,{...event,livemode:false});
    metadata.home_test = 'other';
    revenue.recordInvoice(tracker,event);
    expect(tracker.recordSale).not.toHaveBeenCalled();
    metadata.home_test = experiment.rollout;
    revenue.recordInvoice(tracker,event);
    expect(tracker.recordSale).toHaveBeenCalledWith({orderId:'mailvault:in_1',currency:'EUR',amountMinor:1200,
      paidAt:123000,attribution:{sessionId:'visit',tag:experiment.rollout}});
  } finally { vi.restoreAllMocks(); db.close(); }
});
