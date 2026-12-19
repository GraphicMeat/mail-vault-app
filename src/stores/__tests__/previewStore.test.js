// A list row with no preview line asks the daemon for one (`body.previews`): rows on screen
// mount, so only visible rows ask, batched into one call and never twice for the same message.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const daemonCall = vi.fn();
vi.mock('../../services/daemonClient', () => ({ daemonCall: (...a) => daemonCall(...a) }));

const { usePreviewStore, requestPreview, previewKey } = await import('../previewStore.js');

const flush = () => new Promise((r) => setTimeout(r, 80));

beforeEach(() => {
  daemonCall.mockReset();
  usePreviewStore.setState({ texts: {} });
});

describe('previewStore', () => {
  it('batches the rows that ask into one body.previews call and keeps the answers', async () => {
    daemonCall.mockResolvedValue({ previews: [{ accountId: 'a1', mailbox: 'INBOX', uid: 7, text: 'Hi Ann' }] });
    requestPreview('a1', 'INBOX', 7);
    requestPreview('a1', 'INBOX', 8);
    await flush();
    expect(daemonCall).toHaveBeenCalledTimes(1);
    expect(daemonCall).toHaveBeenCalledWith('body.previews', {
      items: [{ accountId: 'a1', mailbox: 'INBOX', uid: 7 }, { accountId: 'a1', mailbox: 'INBOX', uid: 8 }],
    });
    expect(usePreviewStore.getState().texts[previewKey('a1', 'INBOX', 7)]).toBe('Hi Ann');
  });

  it('never asks twice for the same message, found or not', async () => {
    daemonCall.mockResolvedValue({ previews: [] });
    requestPreview('a1', 'INBOX', 9);
    await flush();
    requestPreview('a1', 'INBOX', 9);
    await flush();
    expect(daemonCall).toHaveBeenCalledTimes(1);
  });

  it('a failed call leaves rows as they were, and they ask again later', async () => {
    daemonCall.mockRejectedValueOnce(new Error('daemon down'));
    requestPreview('a1', 'INBOX', 10);
    await flush();
    expect(usePreviewStore.getState().texts).toEqual({});
    daemonCall.mockResolvedValue({ previews: [{ accountId: 'a1', mailbox: 'INBOX', uid: 10, text: 'Second try' }] });
    requestPreview('a1', 'INBOX', 10);
    await flush();
    expect(usePreviewStore.getState().texts[previewKey('a1', 'INBOX', 10)]).toBe('Second try');
  });

  it('sends the Message-ID so the daemon can prove a local copy', async () => {
    daemonCall.mockResolvedValue({ previews: [] });
    requestPreview('a1', 'INBOX', 11, '<m@x>');
    await flush();
    expect(daemonCall).toHaveBeenCalledWith('body.previews', { items: [{ accountId: 'a1', mailbox: 'INBOX', uid: 11, messageId: '<m@x>' }] });
  });
});
