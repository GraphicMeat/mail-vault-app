import { describe, expect, it } from 'vitest';
import { folderPickerLabels } from '../folderPickerLabels';

const box = (path, delimiter = '/') => ({ path, delimiter, name: path.split(delimiter).pop() });
const labels = (...boxes) => Object.fromEntries(folderPickerLabels(boxes));

describe('folder names in a flat picker', () => {
  it('names the parent of a folder only where another shares its name', () => {
    expect(labels(box('INBOX'), box('Work/A/Invoices'), box('Work/B/Invoices'), box('Work/Plans'))).toEqual({
      INBOX: 'INBOX', 'Work/A/Invoices': 'A › Invoices', 'Work/B/Invoices': 'B › Invoices', 'Work/Plans': 'Plans',
    });
  });
  it('goes up until the names differ, and leaves a top-level one as it is', () => {
    expect(labels(box('Done'), box('X/2026/Done'), box('Y/2026/Done'))).toEqual({
      Done: 'Done', 'X/2026/Done': 'X › 2026 › Done', 'Y/2026/Done': 'Y › 2026 › Done',
    });
  });
  it('reads the names the server encoded, and finds a delimiter it was not given', () => {
    expect(labels({ path: 'INBOX.Entw&APw-rfe', name: 'Entw&APw-rfe', delimiter: '.' })).toEqual({ 'INBOX.Entw&APw-rfe': 'Entwürfe' });
    expect(labels({ path: 'A.Done', name: 'Done' }, { path: 'B.Done', name: 'Done' })).toEqual({ 'A.Done': 'A › Done', 'B.Done': 'B › Done' });
    expect(labels({ path: 'a/b', name: 'a/b' })).toEqual({ 'a/b': 'a/b' });
  });
});
