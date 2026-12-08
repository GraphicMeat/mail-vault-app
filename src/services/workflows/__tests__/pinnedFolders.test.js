import { beforeEach, describe, expect, it } from 'vitest';
import { useSettingsStore } from '../../../stores/settingsStore';
import { prunePinsToServerList } from '../pinnedFolders';

const box = (path, children = []) => ({ name: path, path, children });

beforeEach(() => {
  useSettingsStore.setState({ pinnedFolders: { a: ['Clients', 'Gone', 'Work/Acme'], b: ['Elsewhere'] } });
});

describe('prunePinsToServerList', () => {
  it('drops pins whose folder the server no longer lists, nested ones included', () => {
    prunePinsToServerList('a', [box('INBOX'), box('Clients'), box('Work', [box('Work/Acme')])]);
    expect(useSettingsStore.getState().pinnedFolders).toEqual({ a: ['Clients', 'Work/Acme'], b: ['Elsewhere'] });
  });

  it('never prunes against an empty or missing list', () => {
    prunePinsToServerList('a', []);
    prunePinsToServerList('a', null);
    prunePinsToServerList('a', undefined);
    expect(useSettingsStore.getState().pinnedFolders.a).toEqual(['Clients', 'Gone', 'Work/Acme']);
  });

  it('touches only the account the list belongs to', () => {
    prunePinsToServerList('a', [box('Clients')]);
    expect(useSettingsStore.getState().pinnedFolders.b).toEqual(['Elsewhere']);
  });

  it('forgets an account whose pins are all gone', () => {
    prunePinsToServerList('b', [box('INBOX')]);
    expect(useSettingsStore.getState().pinnedFolders).toEqual({ a: ['Clients', 'Gone', 'Work/Acme'] });
  });
});
