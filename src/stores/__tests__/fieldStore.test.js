import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockDaemonCall = vi.fn();
vi.mock('../../services/daemonClient', () => ({
  daemonCall: (...args) => mockDaemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));

const { useFieldStore, fieldRowKey, requestRowValues, requestSchema } = await import('../fieldStore');

const PRIORITY = {
  id: 'f1', scope: 'acct-1', name: 'Priority', kind: 'select', position: 0,
  options: [{ id: 'hi', label: 'High', color: '#f00' }, { id: 'lo', label: 'Low', color: '' }],
};
const OWNER = { id: 'g1', scope: '*', name: 'Owner', kind: 'text', position: 0, options: [] };

const email = { uid: 7, messageId: '<abc@example.com>' };
const location = { accountId: 'acct-1', mailbox: 'INBOX' };

beforeEach(() => {
  mockDaemonCall.mockReset().mockResolvedValue({});
  useFieldStore.setState({ fields: {}, byRow: {} });
});

describe('custom fields', () => {
  it('loads the schema an account can use', async () => {
    mockDaemonCall.mockResolvedValueOnce([OWNER, PRIORITY]);
    await useFieldStore.getState().loadFields('acct-1');
    expect(mockDaemonCall).toHaveBeenCalledWith('fields.list', { accountId: 'acct-1' });
    expect(useFieldStore.getState().fieldsFor('acct-1')).toEqual([OWNER, PRIORITY]);
  });

  it('keeps one account’s schema apart from another’s', async () => {
    mockDaemonCall.mockResolvedValueOnce([PRIORITY]).mockResolvedValueOnce([OWNER]);
    await useFieldStore.getState().loadFields('acct-1');
    await useFieldStore.getState().loadFields('acct-2');
    expect(useFieldStore.getState().fieldsFor('acct-1')).toEqual([PRIORITY]);
    expect(useFieldStore.getState().fieldsFor('acct-2')).toEqual([OWNER]);
  });

  it('refreshes other open accounts when a shared field becomes private', async () => {
    useFieldStore.setState({ fields: { 'acct-1': [OWNER], 'acct-2': [OWNER] } });
    const privateField = { ...OWNER, scope: 'acct-2' };
    mockDaemonCall.mockResolvedValueOnce(privateField).mockResolvedValueOnce([privateField]).mockResolvedValueOnce([]);
    await useFieldStore.getState().saveField('acct-2', privateField);
    expect(mockDaemonCall.mock.calls).toEqual([
      ['fields.save', { field: privateField }],
      ['fields.list', { accountId: 'acct-2' }],
      ['fields.list', { accountId: 'acct-1' }],
    ]);
    expect(useFieldStore.getState().fields).toEqual({ 'acct-1': [], 'acct-2': [privateField] });
  });

  it('reports a shared field saved even when another account cannot reload it', async () => {
    useFieldStore.setState({ fields: { 'acct-1': [OWNER], gone: [OWNER] } });
    mockDaemonCall.mockImplementation((method, params) =>
      method === 'fields.list' && params.accountId === 'gone' ? Promise.reject(new Error('no such account'))
        : Promise.resolve(method === 'fields.save' ? OWNER : [OWNER]));
    await expect(useFieldStore.getState().saveField('acct-1', OWNER)).resolves.toEqual(OWNER);
  });

  it('sends the row identity when a value is set', async () => {
    await useFieldStore.getState().setValue(email, location, 'f1', 'hi');
    expect(mockDaemonCall).toHaveBeenCalledWith('fields.set', {
      item: { accountId: 'acct-1', mailbox: 'INBOX', uid: 7, messageId: '<abc@example.com>' },
      fieldId: 'f1',
      value: 'hi',
    });
  });

  it('shows the new value before the daemon answers', async () => {
    let resolve;
    mockDaemonCall.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const pending = useFieldStore.getState().setValue(email, location, 'f1', 'hi');
    expect(useFieldStore.getState().valuesFor(email, location)).toEqual({ f1: 'hi' });
    resolve(null);
    await pending;
    expect(useFieldStore.getState().valuesFor(email, location)).toEqual({ f1: 'hi' });
  });

  it('puts the old value back when the daemon refuses', async () => {
    useFieldStore.setState({ byRow: { [fieldRowKey('acct-1', 'INBOX', 7)]: { f1: 'lo' } } });
    mockDaemonCall.mockRejectedValueOnce(new Error('nope'));
    await useFieldStore.getState().setValue(email, location, 'f1', 'hi');
    expect(useFieldStore.getState().valuesFor(email, location)).toEqual({ f1: 'lo' });
  });

  it('clearing a value drops it from the row', async () => {
    useFieldStore.setState({ byRow: { [fieldRowKey('acct-1', 'INBOX', 7)]: { f1: 'hi' } } });
    await useFieldStore.getState().setValue(email, location, 'f1', null);
    expect(useFieldStore.getState().valuesFor(email, location)).toEqual({});
  });

  it('matches the daemon reply back onto the rows it asked about', async () => {
    mockDaemonCall.mockResolvedValueOnce({ values: [{ f1: 'hi' }, {}] });
    const rows = [
      { email: { uid: 7, messageId: '<one@x>' }, location },
      { email: { uid: 8, messageId: '<two@x>' }, location },
    ];
    await useFieldStore.getState().loadRowValues(rows);
    expect(useFieldStore.getState().valuesFor(rows[0].email, location)).toEqual({ f1: 'hi' });
    expect(useFieldStore.getState().valuesFor(rows[1].email, location)).toEqual({});
  });

  it('asks for every row on screen in one call', async () => {
    mockDaemonCall.mockResolvedValueOnce({ values: [{}, {}] });
    requestRowValues({ uid: 7, messageId: '<one@x>' }, location);
    requestRowValues({ uid: 8, messageId: '<two@x>' }, location);
    await new Promise(resolve => setTimeout(resolve, 5));
    const asks = mockDaemonCall.mock.calls.filter(([method]) => method === 'fields.values');
    expect(asks).toHaveLength(1);
    expect(asks[0][1].items).toHaveLength(2);
  });

  it('keeps an empty response cached, including when the last value is cleared', async () => {
    mockDaemonCall.mockResolvedValueOnce({ values: [{}] });
    await useFieldStore.getState().loadRowValues([{ email, location }]);
    requestRowValues(email, location);
    await useFieldStore.getState().setValue(email, location, 'f1', 'hi');
    await useFieldStore.getState().setValue(email, location, 'f1', null);
    requestRowValues(email, location);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(mockDaemonCall.mock.calls.filter(([method]) => method === 'fields.values')).toHaveLength(1);
  });

  it('deleting a field forgets its values everywhere on screen', async () => {
    useFieldStore.setState({
      fields: { 'acct-1': [PRIORITY] },
      byRow: { [fieldRowKey('acct-1', 'INBOX', 7)]: { f1: 'hi', g1: 'Ann' } },
    });
    mockDaemonCall.mockResolvedValueOnce({ droppedValues: 1 }).mockResolvedValueOnce([]);
    await useFieldStore.getState().deleteField('acct-1', 'f1');
    expect(useFieldStore.getState().valuesFor(email, location)).toEqual({ g1: 'Ann' });
  });

  it('moving a field asks the daemon to renumber, then reloads the schema', async () => {
    mockDaemonCall.mockResolvedValueOnce({ moved: true }).mockResolvedValueOnce([PRIORITY, OWNER]);
    await useFieldStore.getState().moveField('acct-1', 'f1', -1);
    expect(mockDaemonCall.mock.calls[0]).toEqual(['fields.reorder', { id: 'f1', delta: -1 }]);
    expect(mockDaemonCall.mock.calls[1]).toEqual(['fields.list', { accountId: 'acct-1' }]);
    expect(useFieldStore.getState().fieldsFor('acct-1')).toEqual([PRIORITY, OWNER]);
  });

  it('copying a schema reloads the account that received it', async () => {
    mockDaemonCall.mockResolvedValueOnce([PRIORITY]).mockResolvedValueOnce([PRIORITY]);
    await useFieldStore.getState().copyFields(['f1'], 'acct-2');
    expect(mockDaemonCall.mock.calls[0]).toEqual(['fields.copy', { fieldIds: ['f1'], accountId: 'acct-2' }]);
    expect(mockDaemonCall.mock.calls[1]).toEqual(['fields.list', { accountId: 'acct-2' }]);
  });

  it('a row with no resolvable folder is left alone rather than keyed wrongly', async () => {
    const done = await useFieldStore.getState().setValue(email, { accountId: 'acct-1', mailbox: 'UNIFIED' }, 'f1', 'hi');
    expect(done).toBe(false);
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });
});

describe('asking for a schema', () => {
  it('asks once, and a refusal never escapes as an unhandled rejection', async () => {
    mockDaemonCall.mockRejectedValue(new Error('no daemon'));
    requestSchema('acct-9');
    requestSchema('acct-9');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(mockDaemonCall.mock.calls.filter(([method]) => method === 'fields.list')).toHaveLength(1);
  });

  it('does not ask for a schema it already has', async () => {
    useFieldStore.setState({ fields: { 'acct-3': [] } });
    requestSchema('acct-3');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });
});
