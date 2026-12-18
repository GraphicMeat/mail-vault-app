import { waitForApp, waitForEmails } from './helpers.js';

describe('Large React Aria message lists', function () {
  this.timeout(90000);

  it('paints visible cells across long jumps with a bounded DOM', async () => {
    await waitForApp();
    await waitForEmails();
    const count = 7575;
    await browser.execute(size => {
      const sample = window.__MAIL_STORE__.getState().emails[0];
      const messages = Array.from({ length: size }, (_, i) => ({
        ...sample, uid: 100000 + i, subject: 'Scroll fixture ' + i,
        messageId: '<scroll-' + i + '@example.test>', threadId: 'scroll-' + i,
        date: new Date(Date.now() - i * 1000).toISOString(),
      }));
      window.__SEARCH_STORE__.getState().showRows(messages);
    }, count);
    try {
      await browser.waitUntil(() => browser.execute(() =>
        document.querySelector('.ios-mail [data-testid="row-subject"]')?.textContent.includes('Scroll fixture')
        && document.querySelector('[data-testid="email-row"]').closest('.overflow-y-auto').scrollHeight > 300000),
      { timeout: 15000, timeoutMsg: 'Large list did not mount' });
      for (const fraction of [0.07, 0.6, 1, 0]) {
        await browser.execute(offset => {
          const list = document.querySelector('[data-testid="email-row"]').closest('.overflow-y-auto');
          list.scrollTop = (list.scrollHeight - list.clientHeight) * offset;
        }, fraction);
        await browser.waitUntil(() => browser.execute(offset => {
          const cells = [...document.querySelectorAll('[data-testid="email-row"]')];
          const list = cells[0]?.closest('.overflow-y-auto');
          if (!list || cells.length > Math.ceil(list.clientHeight / 40) + 16) return false;
          if (Math.abs(list.scrollTop - (list.scrollHeight - list.clientHeight) * offset) > 2) return false;
          const { top, height } = list.getBoundingClientRect();
          return cells.some(cell => {
            const rect = cell.getBoundingClientRect();
            return rect.top <= top + height / 2 && rect.bottom >= top + height / 2
              && cell.querySelector('[data-testid="row-subject"]')?.textContent.includes('Scroll fixture');
          });
        }, fraction), { timeout: 5000, interval: 100, timeoutMsg: 'Blank viewport at ' + fraction });
      }
    } finally {
      await browser.execute(() => window.__SEARCH_STORE__.getState().clearSearch());
    }
  });
});
