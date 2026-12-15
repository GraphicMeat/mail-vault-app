// Reuse the same platform choice as the control, including iPadOS and Linux ARM.
const platform = document.documentElement.dataset.coastPlatform;
const installer = [...document.querySelectorAll('[data-os]')].find(a => a.dataset.os === platform);
const phone = platform === 'mobile';
for (const link of document.querySelectorAll('[data-get]')) {
  if (phone) {
    link.href = '#send';
    (link.querySelector('span') || link).textContent = 'Get desktop link';
  } else if (installer) {
    link.href = installer.href;
    if (link.dataset.place === 'hero') {
      link.querySelector('span').textContent = 'Download free for ' + installer.querySelector('strong').textContent;
    }
  }
}
if (phone) {
  const send = document.querySelector('#send');
  send.querySelector('.phone-note').hidden = false;
  document.querySelector('.proof').after(send);
  if (location.hash === '#send') send.scrollIntoView();
}
document.querySelector('#copy').addEventListener('click', async () => {
  const url = new URL('./#download', location.href).href;
  const result = document.querySelector('#result');
  try {
    await navigator.clipboard.writeText(url);
    result.textContent = 'Link copied.';
  } catch {
    result.textContent = 'Copy this link manually — ' + url;
  }
});

// Keep a buffer of real reviews on each side so links never need duplicate IDs or clones.
const quotes = document.querySelector('#quotes');
const controls = document.querySelector('.quote-controls');
const [motion, previous, next] = controls.querySelectorAll('button');
const status = controls.querySelector('[role=status]');
const cards = quotes.children;
const middle = Math.floor((cards.length - 1) / 2);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let paused = reducedMotion.matches;
let onscreen = false;
let touching = false;
let hovering = false;
let manual = false;
let pending = 0;
let resumeAt = 0;
let step = 0;
let position = 0;
let frame = 0;
let lastTime = 0;
let lastLinkUpdate = 0;
let scrollTimer;

function draw() {
  // Native scrolling rounds to device pixels. Keep the fractional remainder
  // on the cards for smooth motion even at a slow reading speed.
  quotes.scrollLeft = position;
  quotes.style.setProperty('--drift', (quotes.scrollLeft - position) + 'px');
}

function updateLinks(announce = false) {
  const authors = [];
  Array.from(cards).forEach((card, index) => {
    const left = index * step - position;
    card.inert = left + card.offsetWidth <= 1 || left >= quotes.clientWidth - 1;
    if (!card.inert) authors.push(card.querySelector('a').textContent.replace(' ↗', ''));
  });
  if (announce) status.textContent = 'Showing reviews by ' + authors.join(' and ');
}

function recycle() {
  const shift = Math.round(position / step) - middle;
  for (let i = 0; i < shift; i++) quotes.append(quotes.firstElementChild);
  for (let i = 0; i > shift; i--) quotes.prepend(quotes.lastElementChild);
  position -= shift * step;
  draw();
}

function tick(now) {
  frame = 0;
  if (now >= resumeAt && lastTime) {
    position += Math.min(now - lastTime, 50) * 0.018;
    if (position >= (middle + 1) * step) {
      recycle();
      updateLinks();
    } else {
      draw();
      if (now - lastLinkUpdate >= 100) {
        updateLinks();
        lastLinkUpdate = now;
      }
    }
  }
  lastTime = now;
  frame = requestAnimationFrame(tick);
}

function syncMotion() {
  const stop = !step || paused || !onscreen || document.hidden || touching || hovering ||
    manual || quotes.contains(document.activeElement) || controls.querySelector(':focus-visible');
  if (stop) {
    if (frame) cancelAnimationFrame(frame);
    frame = lastTime = 0;
  } else if (!frame) frame = requestAnimationFrame(tick);
}

function showMotionState() {
  motion.setAttribute('aria-label', paused ? 'Play testimonials' : 'Pause testimonials');
  motion.children[0].toggleAttribute('hidden', paused);
  motion.children[1].toggleAttribute('hidden', !paused);
  syncMotion();
}

function layoutReviews() {
  step = cards[1].getBoundingClientRect().left - cards[0].getBoundingClientRect().left;
  if (!step) return;
  position = middle * step;
  draw();
  updateLinks();
  syncMotion();
}

function finishManual() {
  if (!manual || touching || !step) return;
  clearTimeout(scrollTimer);
  position = quotes.scrollLeft;
  recycle();
  updateLinks(true);
  manual = false;
  resumeAt = performance.now() + 4000;
  if (pending) moveNext();
  else syncMotion();
}

function beginManual() {
  manual = true;
  syncMotion();
  quotes.style.removeProperty('--drift');
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(finishManual, 200);
}

function moveNext() {
  if (!step || manual || !pending) return;
  const direction = Math.sign(pending);
  pending -= direction;
  beginManual();
  const current = quotes.scrollLeft / step;
  const target = direction > 0 ? Math.floor(current + 0.02) + 1 : Math.ceil(current - 0.02) - 1;
  quotes.scrollTo({ left: target * step, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  if (reducedMotion.matches) finishManual();
}

function advance(direction) {
  pending += direction;
  moveNext();
}

quotes.classList.add('ready');
for (let i = 0; i < middle; i++) quotes.prepend(quotes.lastElementChild);
controls.hidden = false;
layoutReviews();
showMotionState();
motion.addEventListener('click', () => {
  paused = !paused;
  showMotionState();
});
reducedMotion.addEventListener?.('change', () => {
  paused = reducedMotion.matches;
  if (paused) layoutReviews();
  showMotionState();
});
previous.addEventListener('click', () => advance(-1));
next.addEventListener('click', () => advance(1));
controls.addEventListener('keydown', event => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    advance(event.key === 'ArrowRight' ? 1 : -1);
  }
});
const feedback = document.querySelector('#feedback');
feedback.addEventListener('pointerenter', event => {
  hovering = event.pointerType === 'mouse';
  syncMotion();
});
feedback.addEventListener('pointerleave', () => { hovering = false; syncMotion(); });
feedback.addEventListener('focusin', syncMotion);
feedback.addEventListener('focusout', () => requestAnimationFrame(syncMotion));
quotes.addEventListener('touchstart', () => { touching = true; beginManual(); }, { passive: true });
function releaseTouch() {
  touching = false;
  beginManual();
}
quotes.addEventListener('touchend', releaseTouch);
quotes.addEventListener('touchcancel', releaseTouch);
quotes.addEventListener('wheel', event => { if (event.deltaX) beginManual(); }, { passive: true });
quotes.addEventListener('scroll', () => {
  if (!manual) return;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(finishManual, 160);
});
document.addEventListener('visibilitychange', syncMotion);
window.addEventListener('resize', layoutReviews);
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => {
    onscreen = entry.isIntersecting;
    syncMotion();
  }).observe(quotes);
}
