/* The help hub's search box narrows the list while you type; Enter searches the whole site. */
(() => {
  const field = document.querySelector('.hp-search input');
  const none = document.querySelector('.hp-none');
  if (!field || !none) return;
  field.addEventListener('input', () => {
    const words = field.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const group of document.querySelectorAll('.hp-hub')) {
      let here = 0;
      for (const row of group.querySelectorAll('li')) {
        row.hidden = !words.every(word => row.dataset.k.includes(word));
        if (!row.hidden) here++;
      }
      // "Most used" repeats pages listed below.
      group.hidden = !here || (words.length > 0 && group.classList.contains('hp-top'));
      shown += here;
    }
    none.hidden = shown > 0;
  });
})();
