// dist/thread.html: several mails in one page, each in a sandboxed frame with no origin of its own.
const host = window.webkit?.messageHandlers?.host;
const post = (message) => host?.postMessage?.(message);
let frames = [];
let posted = -1;

function postHeight() {
  const height = document.body.scrollHeight;
  if (height === posted) return;
  posted = height;
  post({ type: 'height', height });
}

window.addEventListener('message', (e) => {
  const index = frames.findIndex((f) => f.contentWindow === e.source);
  if (index < 0) return;
  const { type, height, open, text } = e.data || {};
  if (type === 'height' && height >= 0) {
    frames[index].style.height = `${height}px`;
    postHeight();
  } else if (type === 'fold') post({ type, open, index });
  else if (type === 'selection') post({ type, text, index });
});

window.thread = {
  /** Shows these mails instead of the ones before. Each item is mailPage.build's options. */
  set(items) {
    frames = items.map((item) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts allow-popups');
      frame.srcdoc = globalThis.mailPage.build(item);
      return frame;
    });
    document.body.replaceChildren(...frames);
    postHeight();
  },
};
