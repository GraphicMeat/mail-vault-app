import { describe, expect, it } from 'vitest';
import { EXPORT_BODY, EXPORT_OPTIONS, EXPORT_PREVIEW } from '../../components/export/exportLayout';
import { readFileSync } from 'node:fs';

// The declarations of the first rule whose selector list is exactly `selector`.
const rule = (css, selector) => {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `${selector} {`).toBeGreaterThan(-1);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
};

describe('quick actions menu', () => {
  // The buttons fade their hover ground over 320ms: in a menu the item the
  // pointer just left still reads as lit while the next one lights up, two
  // highlighted actions at once.
  it('lights one item at a time: its items have no hover fade', () => {
    const css = readFileSync('src/styles/quick-actions.css', 'utf8');
    expect(rule(css, '.quick-actions-menu .quick-actions-trigger,\n.quick-actions-menu .quick-action-button'))
      .toMatch(/transition:\s*none/);
  });
});

describe('settings window', () => {
  // `overflow: hidden` still lets a focus or scrollIntoView scroll the panel:
  // the whole window slid up, its heading under the traffic lights and an
  // empty band at the bottom. `clip` cannot be scrolled at all.
  it('cannot be scrolled as a whole', () => {
    const css = readFileSync('src/styles/settings.css', 'utf8');
    expect(rule(css, '.settings-window')).toMatch(/overflow:\s*clip/);
  });
});

describe('message grid row', () => {
  // The account bar anchors to the face, not the content the selection
  // checkmark pushes aside: it stays on the row's left edge.
  it('anchors the account marks to the face', () => {
    const css = readFileSync('src/ui/aria/mail-grid.css', 'utf8');
    expect(rule(css, '.ios-face')).toMatch(/position:\s*relative/);
  });
});

describe('boxes that scroll', () => {
  const css = readFileSync('src/styles/settings.css', 'utf8');

  it('keeps the Settings menu its width with and without a scrollbar', () => {
    // The pages scroll under a search box that stays: the bar is theirs.
    expect(rule(readFileSync('src/styles/settings-usability.css', 'utf8'), '.settings-nav-pages')).toMatch(/scrollbar-gutter:\s*stable/);
    expect(rule(css, '.settings-navigation')).not.toMatch(/scrollbar-gutter/);
  });

  // Measured in the running app (1200 wide): the table was 904px in a 751px box, Duration and Result out of sight.
  it('fits the network log in its box: the host and the account give way', () => {
    expect(rule(css, '.net-activity-table td.net-activity-give')).toMatch(/max-width:\s*0/);
    expect(css).toMatch(/@container \(max-width: 700px\) \{\n {2}\.net-activity-table thead/);
    // And keeps the scrollbar's room: WebKit laid the table out before the bar came, 17px too wide.
    expect(readFileSync('src/components/settings/views/NetworkActivityView.jsx', 'utf8')).toMatch(/max-h-\[28rem\] overflow-y-auto \[scrollbar-gutter:stable\]/);
  });

  // The visually hidden inputs inside are absolute: in a scroller that does not hold them they made the
  // whole export dialog scroll as well, a second bar beside the first.
  it('holds the export options in one scroller', () => {
    for (const file of ['SocialExportPanel', 'ExportFilesPanel']) {
      expect(readFileSync(`src/components/export/${file}.jsx`, 'utf8'), file).toMatch(/\$\{EXPORT_OPTIONS\} /);
    }
    expect(EXPORT_OPTIONS.split(' ')).toEqual(expect.arrayContaining(['relative', 'md:overflow-y-auto']));
  });

  // On a phone the 320px options column left the preview 18px and lay over its buttons.
  it('puts the export options under the preview where both do not fit', () => {
    expect(EXPORT_BODY.split(' ')).toEqual(expect.arrayContaining(['flex-col', 'md:flex-row']));
    for (const classes of [EXPORT_BODY, EXPORT_OPTIONS, EXPORT_PREVIEW])
      for (const name of classes.split(' ')) expect(name).not.toMatch(/^(w-80|flex-1|min-h-0|overflow-y-auto|flex-row)$/);
  });
});

// Minimized windows sat on the open mail's header buttons, and the selection bar on its attachments.
describe('what floats over an open mail', () => {
  const css = readFileSync('src/ui/mail/workspace.css', 'utf8');

  it('sits at the bottom, minimized windows over the toasts', () => {
    const stack = readFileSync('src/App.jsx', 'utf8').match(/data-minimized-stack=""[^>]*className="([^"]*)"/)[1];
    expect(stack).not.toMatch(/\btop-/);
    expect(css).toMatch(/\n[^\n]*\[data-minimized-stack\] \{\s*right: 1\.5rem;\s*bottom: calc\(1\.5rem \+ var\(--toast-dock-height, 0px\)\)/);
  });

  it('gives a notice that stays its room in the reader and in Settings, not a brief one', () => {
    expect(css).toMatch(/:where\(body:has\(\[data-toast-dock='bottom'\] > :not\(\[data-brief\]\):not\(:empty\)\)\) :is\(\[data-mail-reader\], \.settings-content\) \{\s*padding-bottom: calc\(var\(--toast-dock-height, 0px\) \+ 1\.5rem\)/);
    for (const file of ['Toast', 'UndoSendToast']) expect(readFileSync(`src/components/${file}.jsx`, 'utf8'), file).toMatch(/<ToastShell[^>]*\bbrief\b/);
  });

  it('takes its room from the reader, not from what the mail holds', () => {
    expect(css).toMatch(/:has\(\[data-testid='selection-action-bar'\]\) \[data-mail-reader\] \{\s*padding-bottom: calc\(var\(--toast-dock-height, 0px\) \+ 1\.5rem\)/);
    expect(css).toMatch(/:has\(\[data-minimized-stack\]:not\(\[data-raised\]\)\) \[data-mail-reader\] \{\s*padding-bottom: calc\(var\(--toast-dock-height, 0px\) \+ var\(--minimized-height, 0px\) \+ 1\.5rem\)/);
  });
});
