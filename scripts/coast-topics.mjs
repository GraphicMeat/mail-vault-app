import { readFileSync } from 'node:fs';

// Stable slugs let each language link to the same section without relying on
// translated headlines or the order articles happen to appear in the index.
const labels = {
  en: ['Browse by topic','Free up space','Backups & archives','Compare email apps','Privacy & security','Organize your inbox','Email basics','MailVault updates','Switch providers','Other topics'],
  de: ['Nach Thema','Speicher freigeben','Backups & Archive','E-Mail-Apps vergleichen','Datenschutz & Sicherheit','Posteingang organisieren','E-Mail-Grundlagen','MailVault-Neuigkeiten','Anbieter wechseln','Weitere Themen'],
  fr: ['Par thème','Libérer de l’espace','Sauvegardes et archives','Comparer les applications','Confidentialité et sécurité','Organiser sa messagerie','Les bases du courriel','Actualités MailVault','Changer de fournisseur','Autres sujets'],
  es: ['Por tema','Liberar espacio','Copias y archivos','Comparar aplicaciones','Privacidad y seguridad','Organizar el correo','Conceptos básicos','Novedades de MailVault','Cambiar de proveedor','Otros temas'],
  it: ['Per argomento','Liberare spazio','Backup e archivi','Confrontare le app','Privacy e sicurezza','Organizzare la posta','Nozioni di base','Novità di MailVault','Cambiare provider','Altri argomenti'],
  ja: ['トピックから探す','空き容量を増やす','バックアップと保存','メールアプリの比較','プライバシーと安全','受信トレイの整理','メールの基礎','MailVault の最新情報','プロバイダーの変更','その他'],
  ko: ['주제별 탐색','공간 확보','백업 및 보관','이메일 앱 비교','개인정보 및 보안','받은편지함 정리','이메일 기초','MailVault 소식','제공업체 변경','기타 주제'],
  zh: ['按主题浏览','释放空间','备份与归档','邮件应用比较','隐私与安全','整理收件箱','邮件基础知识','MailVault 动态','更换服务商','其他主题'],
  'pt-br': ['Por assunto','Liberar espaço','Backups e arquivos','Comparar aplicativos','Privacidade e segurança','Organizar a caixa de entrada','Conceitos básicos','Novidades do MailVault','Mudar de provedor','Outros assuntos']
};

function categories(kind, lang) {
  const [, space, backup, compare, privacy, organize, basics, news, switchProvider, other] = labels[lang];
  const rules = kind === 'guides' ? [
    ['gmail','Gmail',/gmail/],
    ['outlook','Outlook & Hotmail',/outlook|hotmail/],
    ['icloud','iCloud & Yahoo',/icloud|yahoo/],
    ['storage',space,/free-up|delete|deletion/],
    ['mailstore','MailStore',/mailstore/],
    ['desktop','Mac & Linux',/linux|mac/],
    ['archives',backup,/archive|archiving|imap|vault|closing-account/],
  ] : [
    ['storage',space,/storage(?!-vs)|delete-large|i-have-thousands|old-emails|free-up-space|archive-mail-in-gmail|100gb/],
    ['compare',compare,/review-mailvault|^best-|mailstore-home-review/],
    ['backups',backup,/backup(?!-vendor)|download-all|google-takeout|export-outlook|local-email-storage|which-personal/],
    ['organize',organize,/inbox|organize|search|templates|replied/],
    ['security',privacy,/private|scam|phishing|check-email-link|gdpr|vendor-reads/],
    ['move',switchProvider,/leave-email|move-mailstore|notion-mail|third-party-changes/],
    ['basics',basics,/imap|pop3|smtp|eml|mbox|oauth|bcc|message-id|headers/],
    ['product',news,/mailvault|stuck-in-the-past|sandbox-signing/]
  ];
  return [...rules,['other',other,/.*/]];
}

const slug = href => href.split('/').pop().split('.html')[0];

const dateLabels = {
  en: ['By date','By topic','Undated'],
  de: ['Nach Datum','Nach Thema','Ohne Datum'],
  es: ['Por fecha','Por tema','Sin fecha'],
  fr: ['Par date','Par thème','Sans date'],
  it: ['Per data','Per argomento','Senza data'],
  ja: ['日付順','トピック別','日付なし'],
  ko: ['날짜순','주제별','날짜 없음'],
  zh: ['按日期','按主题','未注明日期'],
  'pt-br': ['Por data','Por assunto','Sem data']
};

// Read the English source once for all languages. The help sidebar contains
// another <time> for editorial review, which is not the publication date.
const published = new Map();
function publicationDate(file) {
  if (!published.has(file)) {
    const source = readFileSync('website/blog/'+file+'.html','utf8');
    const date = source.match(/"datePublished"\s*:\s*"(\d{4}-\d{2}-\d{2})/)?.[1]
      || source.match(/<article\b[^>]*>\s*<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1]
        .match(/<time datetime="(\d{4}-\d{2}-\d{2})"/)?.[1];
    published.set(file,date || '');
  }
  return published.get(file);
}

function byDate($,lang,topics) {
  const format = new Intl.DateTimeFormat(lang, {month:'long',year:'numeric',timeZone:'UTC'});
  const dates = new Intl.DateTimeFormat(lang, {dateStyle:'medium',timeZone:'UTC'});
  const links = $('#articles tbody a').toArray().map(el => ({
    a:$(el), date:publicationDate(slug(el.attribs.href))
  }));
  links.sort((a,b) => b.date.localeCompare(a.date));
  for (const {a,date} of links) {
    const key = date.slice(0,7) || 'undated';
    if (!topics.has(key)) topics.set(key,{
      name:date ? format.format(new Date(date)) : dateLabels[lang][2],links:[]
    });
    if (date) {
      const title = $('<span>').text(a.text());
      a.empty().append($('<time>').attr('datetime',date).text(dates.format(new Date(date))),title);
    }
    topics.get(key).links.push({a});
  }
}

export function browse($, kind, lang, template) {
  const faq = kind === 'questions';
  const blog = kind === 'articles';
  const chronological = blog && $('html').attr('data-coast-page') === 'blog.html';
  const topics = new Map();
  if (chronological) {
    byDate($,lang,topics);
  } else if (faq) {
    $('#topics tbody a').each((_,a) => {
      const key = slug(a.attribs.href);
      const name = lang === 'en' && key === 'your-questions' ? 'Subscriptions & ownership' : $(a).text();
      topics.set(key,{name,links:[]});
    });
    $('#questions .mv-faq-q').each((_,li) => {
      const a = $(li).find('a');
      topics.get(slug(a.attr('href'))).links.push({a,id:li.attribs.id});
    });
  } else {
    const rules = categories(kind,lang);
    for (const [key,name] of rules) topics.set(key,{name,links:[]});
    $('#'+kind+' tbody a').each((_,el) => {
      const a = $(el);
      const file = slug(a.attr('href'));
      const [key] = rules.find(([, , pattern]) => pattern.test(file));
      if (lang === 'en' && kind === 'guides') {
        const short = template('.guide-grid a[href="/b/guides/'+file+'.html"]').text();
        if (short) a.text(short);
      }
      topics.get(key).links.push({a});
    });
  }

  $('html').removeClass('scroll-smooth');
  $('.mv-help-sidebar').remove();
  $('.mv-help-layout').addClass('browse');
  const content = $('.mv-help-content');
  const heading = $('<div class="browse-head">').prependTo(content);
  $('<div>').append(content.children('.mv-help-breadcrumb,h1')).appendTo(heading);
  content.children('.mv-lead').remove();
  heading.append(content.children('.mv-help-search'));
  const crumb = heading.find('.mv-help-breadcrumb');
  const label = crumb.text().split('/').pop().trim();
  crumb.empty().append($('.coast-head .brand').clone().removeAttr('class').text('MailVault'), ' / ',
    $('<a>').attr('href',$('.coast-foot a[href$="/docs.html"]').attr('href')).text(label));
  const directory = $('#help-directory').empty();
  if (blog) {
    const options = $('<nav class="blog-order">');
    for (const [index,file] of ['blog.html','blog-topics.html'].entries()) {
      const link = $('<a>').attr('href',file).text(dateLabels[lang][index]);
      if (chronological === (index === 0)) link.attr('aria-current','page');
      options.append(link);
    }
    directory.before(options);
    if (chronological) directory.addClass('chronological');
  }
  const nav = $('<nav id="topics" aria-labelledby="topics-label">').appendTo(directory);
  nav.append($('<strong id="topics-label">').text(chronological ? dateLabels[lang][0] : labels[lang][0]));
  const list = $('<section class="topic-list">').attr('id',kind).appendTo(directory);
  if (faq) list.append('<span id="mv-faq-index"></span>');
  if (kind === 'guides') list.append('<span id="backup-guides"></span>');
  if (kind === 'articles') list.append('<span id="email-client-series"></span>');
  for (const [key,{name,links}] of topics) {
    if (!links.length) continue;
    const id = 'topic-'+key;
    nav.append($('<a>').attr('href','#'+id).text(name).append($('<span>').text(links.length)));
    const group = $('<section class="mv-help-group">').attr('id',id).appendTo(list);
    const title = $('<h2>').text(name);
    const back = $('<a class="topic-up" href="#topics">↑</a>').attr('aria-label',chronological ? dateLabels[lang][0] : labels[lang][0]);
    group.append($('<div class="topic-heading">').append(title,back));
    const ul = $('<ul>').appendTo(group);
    for (const {a,id} of links) {
      const li = $('<li class="mv-help-row">').append(a);
      if (id) li.attr('id',id);
      ul.append(li);
    }
  }
  // Old cross-directory fragments still lead to the corresponding collections.
  const related = $('<div class="browse-related">').appendTo(list);
  for (const [id,path] of [['guides','guides'],['articles','blog'],['questions','faq']]) {
    if (id !== kind) related.append($('#links a[href$="/'+path+'.html"]').clone().attr('id',id).removeAttr('aria-current'));
  }
}
