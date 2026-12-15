// @vitest-environment jsdom
// Desktop's Export message on the phone (featureParity `exportMessage`): the viewer's More opens a
// sheet; Image or HTML is drawn by the page, written by the engine (`mobile.export.file`) and handed
// to the share sheet. Without Premium the sheet offers the paywall.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], shared: [] }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.message.body') return { html: '<p>Hello <b>there</b></p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false };
    if (method === 'mobile.export.file') return { path: '/cache/att/abc', name: params.name, mime: params.mime };
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async (f) => { engine.shared.push(f); }),
}));
vi.mock('modern-screenshot', () => ({
  domToCanvas: vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,UE5H' })),
}));

const { default: Viewer } = await import('../Viewer.jsx');
const { exportDocument, exportName } = await import('../ExportMessage.jsx');
const { prepareMailBody } = await import('../mailFrame.js');
const { useMobileStore } = await import('../store.js');

const row = { uid: 7, subject: 'Invoice: May/June', fromName: 'Ada', fromAddress: 'ada@example.test', to: [{ name: 'Grace', address: 'grace@example.test' }], dateMs: Date.UTC(2026, 4, 1), snippet: '', seen: true, flagged: false, hasAttachments: false };
const premium = (on) => useMobileStore.setState((s) => ({ premium: { ...s.premium, premium: on } }));

beforeEach(() => { engine.calls = []; engine.shared = []; premium(true); });
afterEach(cleanup);

async function openExport() {
  render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
  await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.message.body')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: t('mobile.viewer.more') }));
  fireEvent.click(await screen.findByText(t('export.dialog.exportMessageTitle')));
  return screen.findByRole('button', { name: t('common.export') });
}

describe('export message', () => {
  it('the page has the header card, the cleaned body and the mark', () => {
    const html = exportDocument({ prepared: prepareMailBody({ html: '<p>Hello<script>x()</script></p>' }), row });
    expect(html).toContain('Invoice: May/June');
    expect(html).toContain('Ada &lt;ada@example.test&gt;');
    expect(html).toContain('Grace &lt;grace@example.test&gt;');
    expect(html).toContain('Hello');
    expect(html).not.toContain('<script');
    expect(html).toContain(t('svc.exportDocument.exportedFromMailvault'));
    expect(html.indexOf('data-mv-export-head')).toBeLessThan(html.indexOf('Hello'));
  });

  it('an image the viewer loads by the shell\'s URL is in the file as data: the file opens anywhere', () => {
    const prepared = prepareMailBody({ html: '<p><img src="mvpart://localhost/tok-b" alt="b"></p>' });
    const html = exportDocument({ prepared, row, inline: { 'mvpart://localhost/tok-b': 'data:image/png;base64,QUJD' } });
    expect(html).toContain('data:image/png;base64,QUJD');
    expect(html).not.toContain('mvpart://localhost/tok-b');
  });

  it('a file name from the subject, without path characters', () => {
    expect(exportName('Invoice: May/June', 'png', 'Export')).toBe('Invoice May June.png');
    expect(exportName('', 'html', 'Export')).toBe('Export.html');
  });

  it('HTML: written by the engine and shared', async () => {
    const go = await openExport();
    fireEvent.click(screen.getByLabelText(t('export.dialog.formatHtmlLabel')));
    fireEvent.click(go);
    await waitFor(() => expect(engine.shared).toHaveLength(1));
    const [, params] = engine.calls.find(([m]) => m === 'mobile.export.file');
    expect(params.mime).toBe('text/html');
    expect(params.name).toBe('Invoice May June.html');
    const text = new TextDecoder().decode(Uint8Array.from(atob(params.base64), (c) => c.charCodeAt(0)));
    expect(text).toContain('there');
    expect(engine.shared[0]).toEqual({ path: '/cache/att/abc', name: 'Invoice May June.html', mime: 'text/html' });
  });

  it('Image: drawn to a PNG', async () => {
    fireEvent.click(await openExport());
    await waitFor(() => expect(engine.shared).toHaveLength(1));
    const [, params] = engine.calls.find(([m]) => m === 'mobile.export.file');
    expect(params).toMatchObject({ mime: 'image/png', base64: 'UE5H', name: 'Invoice May June.png' });
  });

  it('without Premium: the paywall, nothing written', async () => {
    premium(false);
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    await waitFor(() => expect(engine.calls.some(([m]) => m === 'mobile.message.body')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: t('mobile.viewer.more') }));
    fireEvent.click(await screen.findByText(t('export.dialog.exportMessageTitle')));
    expect(screen.getByText(t('export.dialog.saveMessageOrThreadOffline'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('common.upgrade') }));
    expect(useMobileStore.getState().paywall).toBeTruthy();
    expect(engine.calls.some(([m]) => m === 'mobile.export.file')).toBe(false);
  });
});
