// Display short task names first. Keep the localized reference lists and
// screenshots in native disclosures so the page works without JavaScript.
const groups = [
  ['storage','bulk-operations'],
  ['multi-account','email-management','threading','chat-view'],
  ['explorer','insights','customization'],
  ['security','performance'],
  ['premium','scheduled-send']
];

const copy = {
  en:['Keep a copy','Read and reply','Find and organize','Privacy and performance','Premium'],
  de:['E-Mails sichern','Lesen und antworten','Suchen und ordnen','Datenschutz und Leistung','Premium'],
  fr:['Conserver une copie','Lire et répondre','Trouver et organiser','Confidentialité et performances','Premium'],
  es:['Guardar una copia','Leer y responder','Buscar y organizar','Privacidad y rendimiento','Premium'],
  it:['Conserva una copia','Leggi e rispondi','Trova e organizza','Privacy e prestazioni','Premium'],
  ja:['メールの保存','読む・返信する','検索と整理','プライバシーと性能','Premium'],
  ko:['메일 보관','읽기 및 답장','검색 및 정리','개인정보 및 성능','Premium'],
  zh:['备份邮件','阅读和回复','查找和整理','隐私与性能','Premium'],
  'pt-br':['Guardar uma cópia','Ler e responder','Encontrar e organizar','Privacidade e desempenho','Premium']
};
const tasks = {
  storage:'Save email on your computer and read it offline',
  'bulk-operations':'Archive or delete messages in batches',
  'multi-account':'See all your accounts in one inbox',
  'email-management':'Write, reply and search across folders',
  threading:'Read a whole conversation in order',
  'chat-view':'View email as a chat',
  explorer:'Browse by sender, date or conversation',
  insights:'See who fills your inbox',
  customization:'Choose your layout, colors and shortcuts',
  security:'Check senders, links and network activity',
  performance:'See how MailVault syncs your mail',
  premium:'Automate backups, cleanup and migration',
  'scheduled-send':'Schedule a message in any time zone'
};

export function features($,lang) {
  const main = $('#main');
  const sections = main.children('section');
  const hero = sections.first();
  const cta = sections.eq(-2);
  const title = hero.find('h1').removeAttr('class');
  const description = hero.find('p').first().removeAttr('class');
  if (lang === 'en') {
    title.html('One inbox.<br><em>Your own archive.</em>');
    description.text('Read mail from all your accounts, save a copy on your computer and search it offline. Manual backups are free. Premium adds automatic backups and cleanup.');
  } else title.find('span').replaceWith($('<em>').text(title.find('span').text()));
  const demo = $('.coast-foot a[href^="/demo/"]').first().clone();
  const preview = demo.clone().addClass('feature-preview').empty()
    .append($('<img src="/b/inbox.webp" width="1230" height="740">').attr('alt',$('.mv-feature-content img').first().attr('alt').split(' · ')[0]));
  const actions = $('<div class="feature-actions">').append(cta.find('[data-hero-platform]').clone(),
    demo.addClass('mv-button mv-secondary'));
  if (lang === 'en') demo.text('Try the demo');
  const intro = $('<div class="feature-intro wrap">').append(
    $('<div>').append(title,description,actions),preview);
  const guide = $('<div class="feature-guide wrap">');
  const navigation = $('<nav class="feature-jumps">');
  for (const [index,ids] of groups.entries()) {
    const group = $('<section class="feature-group">').attr('id','group-'+ids[0]).appendTo(guide);
    navigation.append($('<a>').attr('href','#group-'+ids[0]).text(copy[lang][index]));
    group.append($('<h2>').text(copy[lang][index]));
    const rows = $('<div>').appendTo(group);
    for (const id of ids) {
      const source = $('#'+id);
      if (!source.length) throw Error('Missing feature '+id);
      const label = lang === 'en' ? tasks[id] : source.find('h2').text().trim();
      const row = $('<details>').attr('id',id).appendTo(rows);
      row.append($('<summary>').text(label));
      const body = $('<div class="feature-body">').appendTo(row);
      const points = source.find('li').removeAttr('class');
      points.find('svg').remove();
      if (lang !== 'en') body.append(source.find('h2').next('p').removeAttr('class'));
      body.append($('<ul>').append(points));
      if (lang === 'en' && id === 'scheduled-send') body.append(source.find('a[href*="faq/"]'));
      if (id === 'premium') body.append(source.find('a[href$="pricing.html"]').removeAttr('class'));
      const media = $('<div class="feature-shots">');
      source.find('picture').each((_,picture) => {
        $(picture).find('img').attr({loading:'lazy',sizes:'(max-width:760px) 90vw, 600px'}).removeAttr('class');
        media.append(picture);
      });
      if (media.children().length) body.append(media);
    }
  }
  const extras = $('#more-features');
  const more = $('<details id="more-features">').append($('<summary>').text(extras.find('h2').text()));
  more.append(extras.find('article').removeAttr('class'));
  const close = $('<div class="feature-close">').append(cta.find('h2').removeAttr('class'),
    $('<div class="feature-actions">').append(cta.find('[data-hero-platform],.mv-text-link')));
  const alternatives = sections.last().removeAttr('class').addClass('feature-alternatives wrap');
  main.empty().append(intro,navigation,guide,$('<div class="feature-extra wrap">').append(more),close,alternatives);
  $('script[src^="/assets/features-page.js"],link[href^="/assets/features-page.css"]').remove();
}
