// Explicit B URLs never change the control site's language preference.
(() => {
  const picker = document.querySelector('.coast-head select');
  const current = picker.value;
  picker.addEventListener('change', () => {
    const dir = picker.value;
    if (dir === current) return;
    let page = document.documentElement.dataset.coastPage ||
      (document.querySelector('[data-auto-download]') ? 'thank-you.html' : 'index.html');
    if (dir !== 'en') {
      if (page === 'start.html') page = 'pricing.html';
      if (['privacy.html','terms.html','download-stats.html','changelog.html'].includes(page)) page = 'index.html';
    }
    const target = new URL('/b/' + (dir === 'en' ? '' : dir + '/') +
      (page === 'index.html' ? '' : page), location.origin);
    const query = new URLSearchParams(location.search);
    for (const key of ['platform','plan','q']) {
      if (query.has(key)) target.searchParams.set(key, query.get(key));
    }
    if (page !== 'index.html') target.hash = location.hash;
    location.assign(target);
  });
  window.addEventListener('pageshow', () => { picker.value = current; });
})();

if (document.querySelector(".coast-head #menu")) {
  const menu = document.querySelector('#menu');
  const links = document.querySelector('#links');
  function toggleMenu(open) {
    links.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
  }
  menu.addEventListener('click', () => toggleMenu(!links.classList.contains('open')));
  document.addEventListener('click', e => {
    if (!menu.contains(e.target)) toggleMenu(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && links.classList.contains('open')) {
      toggleMenu(false);
      menu.focus();
    }
  });
}

// Keep the topic marker in step with scrolling and keyboard navigation.
const topics = [...document.querySelectorAll('.browse #topics a')];
if (topics.length) {
  const sections = topics.map(a => document.getElementById(a.hash.slice(1)));
  let current;
  function showCurrentTopic() {
    const index = sections.findLastIndex(section => section.getBoundingClientRect().top <= 148);
    const active = topics[Math.max(0, index)];
    if (active === current) return;
    current?.removeAttribute('aria-current');
    active.setAttribute('aria-current', 'location');
    current = active;
  }
  showCurrentTopic();
  addEventListener('scroll', showCurrentTopic, { passive:true });
  addEventListener('resize', showCurrentTopic);
}

if (document.documentElement.dataset.coastPage === 'features.html') {
  function showFeature() {
    const target = document.getElementById(location.hash.slice(1));
    if (target?.matches('#main details')) {
      target.open = true;
      target.scrollIntoView();
    }
  }
  addEventListener('hashchange', showFeature);
  showFeature();
}
