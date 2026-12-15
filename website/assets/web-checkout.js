// The "Start free trial" form on the pricing page and /start. It posts to
// /api/billing/checkout-session with no email: Stripe asks for it. This script
// only keeps the form honest: the plan follows the billing toggle, ad tags in
// the address ride along as hidden fields, and a failed checkout is announced.
(() => {
  const forms = document.querySelectorAll('form[data-web-checkout]');
  if (!forms.length) return;
  const query = new URLSearchParams(location.search);
  const tags = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  // Where this browser first arrived from (english-site.js keeps it for 90 days) wins over
  // tags in the address: first touch is what gets credited, and the app's own upgrade link
  // carries tags too. With nothing remembered (no storage, or a browser that objected),
  // the address counts.
  let remembered = null;
  try {
    const saved = JSON.parse(localStorage.getItem('mv-ad-source') || 'null');
    if (saved && saved.utm_source && Date.now() - saved.at < 90 * 864e5) remembered = saved;
  } catch { /* no storage: only the address counts */ }
  const landing = location.pathname.replace(/^\/(?:de|fr|es|it|ja|ko|zh|pt-br)(?=\/)/, '').replace(/^\/|\.html$/g, '') || 'home';
  forms.forEach(form => {
    (remembered ? [...tags, 'first_landing', 'first_touch'] : tags).forEach(tag => {
      const value = remembered ? remembered[tag] : query.get(tag);
      if (!value) return;
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = tag;
      input.value = value.slice(0, 200);
      form.appendChild(input);
    });
    if (window.mvHomeTest) {
      const arm = document.createElement('input');
      arm.type = 'hidden';
      arm.name = 'home_test';
      arm.value = window.mvHomeTest;
      form.appendChild(arm);
    }
    const from = form.querySelector('[name="landing"]') || form.appendChild(Object.assign(document.createElement('input'), { type: 'hidden', name: 'landing' }));
    if (!from.value) from.value = landing;
    const plan = form.querySelector('[data-web-checkout-plan]');
    document.querySelectorAll('input[name="billing"]').forEach(radio => radio.addEventListener('change', () => {
      if (radio.checked && plan) plan.value = radio.value;
    }));
  });
  const error = document.querySelector('[data-web-checkout-error]');
  if (error) error.hidden = query.get('checkout') !== 'failed';
})();
