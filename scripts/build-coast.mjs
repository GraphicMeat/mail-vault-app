// Render a parallel static site from the same localized articles as the control.
// Only write inside website/b. Assets, API endpoints and the demo stay shared.
import { features } from './coast-features.mjs';
import { browse } from './coast-topics.mjs';
import { load } from 'cheerio';
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildIndex } from './build-search-index.mjs';

const root = resolve('website');
const read = file => readFileSync(join(root, file), 'utf8');
const template = load(read('b/index.html'));
const languages = template('.mv-language a').map((_, el) => el.attribs.href.split('/')[2] || 'en').get();
const folders = ['', 'blog', 'guides', 'faq', 'features', 'compare', 'help'];
const prefix = lang => lang === 'en' ? '' : lang + '/';
const base = 'https://mailvaultapp.com';
const destinations = new Map();
for (const language of languages) {
  for (const dir of folders) {
    // Keys are URL paths: posix separators on every OS, or Windows never matches a link.
    const folder = posix.join(prefix(language), dir);
    for (const name of readdirSync(join(root, folder))) {
      if (name.endsWith('.html')) destinations.set(posix.join(folder, name),language);
    }
  }
  destinations.set(prefix(language) + 'guides.html',language);
  destinations.set(prefix(language) + 'blog-topics.html',language);
}

function route(href, file) {
  if (!href || href.startsWith('#')) return href;
  const url = new URL(href, base + '/' + file);
  if (url.origin !== base) return href;
  if (url.pathname === '/demo/') {
    url.searchParams.set('variant', 'b');
    return url.pathname + url.search + url.hash;
  }
  const path = url.pathname.slice(1);
  if (!destinations.has(path.endsWith('/') || !path ? path+'index.html' : path)) return href;
  return '/b/' + path + url.search + url.hash;
}

// Take navigation labels from existing translations, including the localized help sidebar.
function shell(lang) {
  const dir = prefix(lang);
  const local = '/b/' + dir;
  const source = load(read(dir+'docs.html'));
  const $ = load(template.html('.coast-head') + template.html('.coast-foot'), null, false);
  const labels = new Map();
  source('.mv-navlinks a,.mv-nav-download,.mv-footer a,.mv-help-sidebar .mv-help-home').each((_, el) => {
    const href = el.attribs.href.replace('/'+dir, '/');
    if (!labels.has(href)) labels.set(href, source(el).text().trim());
  });
  const guide = source('#guides h2').first().text();
  const article = source('#articles h2').first().text();
  const demo = source('.mv-nav-download.mv-secondary').attr('href');
  const download = source('.mv-nav-download:not(.mv-secondary)').first().text();
  const helpLabel = load(read(dir+'help/tags.html'))('.mv-help-breadcrumb a').first().text();
  const nav = $('#links').empty();
  for (const page of ['features','pricing','help','guides','faq','blog']) {
    const label = page === 'guides' ? (dir ? guide : 'Guides') : page === 'help' ? helpLabel : labels.get('/'+page+'.html');
    nav.append($('<a>').attr('href',local+(page === 'help' ? 'help/' : page+'.html')).text(label));
  }
  $('.mv-language').replaceWith(source.html('.mv-language'));
  $('.brand').attr('href',local);
  $('img').each((_, el) => { el.attribs.src = '/b/' + el.attribs.src; });
  $('.bar .small').removeAttr('data-get data-place').attr('href',dir ? local+'get-started.html?plan=free' : '/b/#download');
  if (dir) {
    $('.bar .small').text(download);
    $('#menu').attr('aria-label',source('.mv-mobile-menu summary').attr('aria-label') || 'Menu');
    $('.site-map h3').eq(1).text(labels.get('/docs.html'));
    $('.site-map h3').eq(2).text(labels.get('https://github.com/GraphicMeat/mail-vault-app/discussions')?.replace(' ↗','') || 'Community');
    labels.set('/guides.html',guide);
    labels.set('/get-started.html?plan=free',download);
    labels.set('/demo/',source('.mv-nav-download.mv-secondary').first().text());
    $('.site-map a[href="./#download"],.site-map a[href="https://graphicmeat.com"]').remove();
  }
  $('.coast-foot a:not(.brand)').each((_, el) => {
    const href = el.attribs.href;
    const key = href.replace(/^\/b\//,'/').replace(/^\/demo\/\?.*/, '/demo/');
    if (dir && labels.get(key)) $(el).text(labels.get(key));
    if (key === '/demo/') el.attribs.href = route(demo || href, 'index.html');
    else if (href === './#download') el.attribs.href = '/b/#download';
    else if (href.startsWith('/b/') && destinations.has(dir + key.slice(1).split('?')[0])) el.attribs.href = local + key.slice(1);
  });
  return { header: $.html('.coast-head'), footer: $.html('.coast-foot'), guide, article };
}

function directory($, name, lang, layout) {
  const kind = { 'guides.html':'guides', 'blog.html':'articles', 'blog-topics.html':'articles', 'faq.html':'questions' }[name];
  if (!kind) return;
  const title = kind === 'guides' ? layout.guide : kind === 'articles' ? layout.article : 'FAQ';
  $('.mv-help-content h1').text(title);
  $('title').text(title+' — MailVault');
  if (lang === 'en') {
    $('.mv-help-content h1').html({
      guides:'Practical <em>guides.</em>', articles:'MailVault <em>blog.</em>', questions:'Frequently asked <em>questions.</em>'
    }[kind]);
  }
  browse($,kind,lang,template);
}

// Keep localized copy, platform detection and email forms from the source.
function localizedHome($) {
  const title = $('.hm-hero h1');
  const lead = $('.hm-hero .hm-lead');
  const actions = $('.hm-hero-actions');
  const demo = $('.coast-foot a[href^="/demo/"]').first().clone();
  const free = $('.hm-hero .hm-free-label');
  const preview = demo.clone().addClass('coast-preview').empty();
  preview.append($('<img src="/b/inbox.webp" width="1230" height="740">')
    .attr('alt', $('.hm-hero video').attr('aria-label') || 'MailVault'));
  actions.append(demo.addClass('mv-button mv-secondary'));
  const mobile = $('.hm-hero .hm-send-hint,.hm-hero .hm-mobile-soon');
  $('.hm-hero-inner').empty().append(title, lead, actions, mobile, free, preview);
  $('.hm-dark').removeClass('hm-dark');
  $('script[src^="/assets/home-hero.js"]').remove();
}

export function render(file, lang, layout = shell(lang)) {
  const dir = prefix(lang);
  const name = file.slice(dir.length);
  const source = name === 'guides.html' ? dir+'docs.html' : name === 'blog-topics.html' ? dir+'blog.html' : file;
  const $ = load(read(source), { scriptingEnabled: false });
  $('html').attr({'data-variant':'b','data-coast-page':name});
  $('meta[name="robots"],link[rel="alternate"][hreflang],link[rel="icon"]').remove();
  $('meta[name="theme-color"]').attr('content','#0956a9');
  $('head').append('<meta name="robots" content="noindex,follow"><link rel="icon" href="/b/mailvault-icon-blue.png"><link rel="stylesheet" href="/b/shell.css?v=lang1"><link rel="stylesheet" href="/b/pages.css?v=2"><script defer src="/b/locale.js?v=lang1"></script>');
  $('script[src^="/gm.js"]').attr('data-tag','coast-b');
  $('script[src^="/assets/english-site.js"]').attr('src','/assets/english-site.js?v=coast4');
  $('.mv-studio').remove();
  $('.mv-header').replaceWith(layout.header);
  $('.mv-footer').replaceWith(layout.footer);
  $('.coast-head .mv-language a').each((_, link) => {
    const target = link.attribs.hreflang.toLowerCase().replace('zh-hans','zh');
    const folder = prefix(target);
    const page = name === 'start.html' && folder ? 'pricing.html' : name;
    link.attribs.href = '/b/' + folder + (page !== 'index.html' && destinations.has(folder + page) ? page : '');
  });
  if (name === 'index.html') localizedHome($);
  if (name === 'features.html') features($,lang);
  if (lang === 'en') $('#help-q').attr('placeholder','Search MailVault');
  // Put the article outline and opening paragraphs ahead of site-wide search.
  const search = $('.mv-help-content form.mv-help-search');
  if (search.length) $('.mv-help-content').append(search);
  // Keep the guide breadcrumb inside the guide directory.
  if (name.startsWith('guides/')) {
    const back = $('.mv-help-content > div > a').first();
    if (back.attr('href') === '/b/'+dir || back.attr('href') === '/'+dir) {
      back.attr('href','/b/'+dir+'guides.html').text('← '+layout.guide);
    }
  }
  $('.mv-help-home img').attr('src','/b/mailvault-icon-blue.png');
  $('.mv-help-sidebar a[href$="/docs.html#guides"]').attr('href','/b/'+dir+'guides.html');
  $('.mv-help-sidebar a[href$="/docs.html#articles"]').attr('href','/b/'+dir+'blog.html');
  directory($,name,lang,layout);
  $('a[href],form[action]').each((_, el) => {
    const key = el.name === 'form' ? 'action' : 'href';
    el.attribs[key] = route(el.attribs[key], source);
  });
  $('.mv-help-sidebar a').removeAttr('aria-current')
    .filter((_, el) => el.attribs.href === '/b/'+file).attr('aria-current','page');
  const current = name === 'blog-topics.html' ? 'blog' : name.split('/')[0].replace(/\.html$/,'');
  $('#links a[href="/b/'+dir+current+(current === 'help' ? '/' : '.html')+'"]').attr('aria-current','page');
  if (!$('.coast-head').length || !$('.coast-foot').length || !$('#main').length) throw Error('Missing layout on '+file);
  return $.html();
}

export function build() {
  const write = (file, value) => {
    const dest = join(root, 'b', file);
    mkdirSync(dirname(dest),{recursive:true});
    writeFileSync(dest,value);
  };
  const manifest = [];
  for (const lang of languages) {
    const dir = prefix(lang);
    const layout = shell(lang);
    for (const [file, language] of destinations) {
      if (file === 'index.html' || language !== lang) continue;
      write(file, render(file,lang,layout));
      manifest.push('b/'+file);
    }
    const index = dir+'search-index.json';
    const data = existsSync(join(root,index)) ? JSON.parse(read(index)) : buildIndex(join(root,dir));
    write(index,JSON.stringify(data.filter(entry => !entry.u.startsWith('b/'))));
  }
  write('pages.json',JSON.stringify(manifest));
  console.log('Built '+manifest.length+' editorial pages across '+languages.length+' languages.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) build();
