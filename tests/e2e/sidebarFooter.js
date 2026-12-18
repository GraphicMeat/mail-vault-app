import assert from 'node:assert/strict';

// Check the actual button targets, including the last segment when Privacy is absent.
export async function assertSidebarFooter(browser, minimumHeight) {
  const { labels, bounds, bar } = await browser.execute(() => {
    const footer = document.querySelector('.sidebar-footer-actions');
    const buttons = [...footer.querySelectorAll('button')];
    const rect = element => {
      const { left, right, top, width, height } = element.getBoundingClientRect();
      return { left, right, top, width, height };
    };
    return { labels: buttons.map(b => b.getAttribute('aria-label')), bounds: buttons.map(rect), bar: rect(footer) };
  });
  assert.deepEqual(labels.slice(-4), ['Report a bug', 'Refer a friend', 'Join Discord', 'Follow on X']);
  const close = (a, b) => assert.ok(Math.abs(a - b) <= 1.5, 'Uneven sidebar bar: ' + JSON.stringify({ bar, bounds }));
  close(bounds[0].left, bar.left);
  for (const [i, button] of bounds.entries()) {
    assert.ok(button.height >= minimumHeight, labels[i] + ' is too short');
    close(button.top, bounds[0].top);
    close(button.width, bounds[0].width);
    if (i) close(button.left, bounds[i - 1].right);
  }
  close(bounds.at(-1).right, bar.right);
}
