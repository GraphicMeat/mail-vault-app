import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';
const root=resolve('website');
// `/demo/` is a Vite application entry, so it intentionally does not carry
// the static marketing shell audited by this suite; neither does `/premium/` (i18n/premium-pages.mjs).
function files(dir) { return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()&&!['node_modules','api','i18n','demo','premium'].includes(e.name)?files(resolve(dir,e.name)):e.isFile()&&e.name.endsWith('.html')?[resolve(dir,e.name)]:[]); }
// `resolve()` joins with the OS separator (`\` on Windows), so the oauth
// exclusion below must check for either separator or it silently stops
// excluding on Windows and callback.html — which carries no shared shell —
// fails every assertion in this suite.
const english=files(root).filter(p=>/<html[^>]*lang="en"/.test(readFileSync(p,'utf8'))&&!/[/\\]oauth[/\\]/.test(p));
describe('English visual rollout',()=>{
 it('has one shared shell, a main landmark and matching language links on every page',()=>{
  for(const p of english){
   const d=new JSDOM(readFileSync(p,'utf8')).window.document;
   const variant = d.documentElement.dataset.variant === 'b';
   if (variant) {
    expect(d.querySelectorAll('.mv-language a[hreflang]'),p).toHaveLength(9);
    expect(d.querySelector('footer img[alt="by Graphic Meat"]'),p).toBeTruthy();
   }
   expect(d.querySelectorAll(variant ? '.coast-head' : '.mv-header').length,p).toBe(1);
   expect(d.querySelectorAll('main').length,p).toBe(1);
   expect(d.querySelectorAll(variant ? '.makers' : '.mv-studio').length,p).toBe(1);
   expect(d.querySelector('#main'),p).not.toBeNull();
   const locale=d.querySelector('.mv-language a[hreflang="de"]');
   const alternate=d.querySelector('link[hreflang="de"]');
   if(alternate) expect(locale.getAttribute('href'),p).toBe(new URL(alternate.href).pathname);
   for(const script of d.querySelectorAll('script:not([src]):not([type="application/ld+json"]):not([type="application/json"])')) new Script(script.textContent,{filename:p});
  }
 });
 it('links every guide, comparison and feature from the new homepage',()=>{
  const d=new JSDOM(readFileSync(resolve(root,'b/index.html'),'utf8')).window.document;
  const links=new Set([...d.querySelectorAll('#guides a')].map(a=>a.getAttribute('href')));
  for(const folder of ['guides','features','compare']){
   for(const file of readdirSync(resolve(root,folder)).filter(f=>f.endsWith('.html'))){
    expect(links).toContain('/b/'+folder+'/'+file);
   }
  }
  for(const href of ['/b/docs.html','/b/faq.html','/b/blog.html','/b/use-cases.html','/b/guides.html']){
   expect(d.querySelector('footer a[href="'+href+'"]'),href).toBeTruthy();
  }
 });
 it('keeps local stylesheet and script dependencies resolvable',()=>{
  for(const p of english){
   const d=new JSDOM(readFileSync(p,'utf8')).window.document;
   for(const el of d.querySelectorAll('link[rel="stylesheet"][href],script[src]')){
    const src=el.getAttribute('src')||el.getAttribute('href');
    if(/^(https?:|\/\/)/.test(src)||src.startsWith('/gm.js'))continue;
    const path=src.split('?')[0];
    expect(existsSync(path.startsWith('/')?resolve(root,'.'+path):resolve(dirname(p),path)),p+': '+src).toBe(true);
   }
  }
 });
 it('keeps reports accessible without exposing personal email addresses',()=>{
  const d=new JSDOM(readFileSync(resolve(root,'index.html'),'utf8')).window.document;
  expect(d.querySelector('#feedback').textContent).not.toMatch(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i);
  for(const img of d.querySelectorAll('.mv-product-icon'))expect(img.src).toMatch(/^https:\/\/graphicmeat.com\/assets\//);
 });
});
