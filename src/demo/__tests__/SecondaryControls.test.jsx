// @vitest-environment jsdom
import { FolderCollection } from '../../ui/workspace/Lists';
import { CheckLabel } from '../../ui/aria/fields';
import { radioGroup as RadioGroup, segments as Segments, select as Select } from '../../ui/aria/elements';
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SettingsTabs, SegmentedChoice } from '../../ui/workspace/screens';
import { details as Details } from '../../ui/aria/elements';
import { createReviewCollections } from '../aria/collections';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('connects each settings tab to the selected panel', () => {
  function Page() {
    const [value, setValue] = useState('first');
    return (
      <SettingsTabs
        label="Settings"
        value={value}
        onChange={setValue}
        tabs={[
          { id: 'first', label: 'First' },
          { id: 'second', label: 'Second' },
        ]}
      >
        {value}
      </SettingsTabs>
    );
  }
  render(<Page />);
  fireEvent.click(screen.getByRole('tab', { name: 'Second' }));
  expect(screen.getByRole('tabpanel').textContent).toBe('second');
});

it('preserves boolean preference values across radio selection', () => {
  const change = vi.fn();
  render(
    <SegmentedChoice
      label="Compact"
      value={false}
      onChange={change}
      options={[
        { label: 'No', value: false },
        { label: 'Yes', value: true },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole('radio', { name: 'Yes' }));
  expect(change).toHaveBeenCalledWith(true);
});

it('expands technical details with a disclosure button', () => {
  render(
    <Details>
      <summary>More</summary>Details
    </Details>,
  );
  const button = screen.getByRole('button', { name: 'More' });
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
});

it('isolates preview views and leaves desktop requests unsupported', () => {
  const rpc = createReviewCollections();
  const view = { id: 'draft', name: 'Review' };
  rpc('views.save', { view });
  expect(rpc('views.list')).toEqual([view]);
  expect(createReviewCollections()('views.list')).toEqual([]);
  expect(rpc('views.evaluate').available).toBe(false);
  expect(rpc('scheduled.send')).toBeUndefined();
  rpc('views.delete', { id: view.id });
  expect(rpc('views.list')).toEqual([]);
});

it('changes the actual numeric preview preference from the toggle group', () => {
  const change = vi.fn();
  const { container } = render(
    <Segments aria-label="Lines">
      <button aria-pressed={false} onClick={() => change(0)}>
        Off
      </button>
      <button aria-pressed={true} onClick={() => change(2)}>
        Two
      </button>
    </Segments>,
  );
  const picker = container.querySelector('[data-review-segments]');
  expect(picker.querySelector('[data-selected]').textContent).toBe('Two');
  fireEvent.click(screen.getByText('Off'));
  expect(change).toHaveBeenCalledWith(0);
  expect(container.querySelector('[data-rac]')).toBeTruthy();
});

it('allows expansion and selection of nested folder tree items', () => {
  vi.stubGlobal('CSS', { escape: (s) => s.replaceAll('/', '\\/') });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const activate = vi.fn();
  const root = {
    name: 'Clients',
    path: 'Clients',
    children: [{ name: 'Work', path: 'Clients/Work', children: [] }],
  };
  function Folders() {
    const [expanded, setExpanded] = useState(new Set());
    return (
      <FolderCollection
        nodes={[root]}
        label="Folders"
        expanded={expanded}
        onToggle={(id) => setExpanded(new Set([id]))}
        onSelect={activate}
        contextMenu={() => undefined}
        unseenOf={() => 0}
        Icon={() => null}
        Pin={() => null}
      />
    );
  }
  render(<Folders />);
  fireEvent.click(screen.getByTestId('folder-toggle'));
  fireEvent.click(screen.getByText('Work'));
  expect(activate).toHaveBeenCalledWith('Clients/Work');
});

it('says which folder row is the open one', () => {
  render(<FolderCollection label="Folders" activeMailbox="Archive"
    nodes={['INBOX', 'Archive'].map((name) => ({ name, path: name, children: [] }))} expanded={new Set()}
    contextMenu={() => undefined} unseenOf={() => 0} Icon={() => <svg />} Pin={() => null} />);
  const current = screen.getAllByTestId('folder-row').filter((row) => row.getAttribute('aria-current') === 'true');
  expect(current.map((row) => row.dataset.path)).toEqual(['Archive']);
});

it('anchors the active compact inbox count to its rail icon', () => {
  render(<FolderCollection compact label="Folders" activeMailbox="INBOX"
    nodes={[{ name: 'Inbox', path: 'INBOX', children: [] }]} expanded={new Set()}
    contextMenu={() => undefined} unseenOf={() => 120} Icon={() => <svg />} />);
  const icon = screen.getByTestId('folder-rail-icon');
  expect(icon.closest('[aria-current="true"]')).toBeTruthy();
  expect(icon.contains(screen.getByTestId('folder-unseen'))).toBe(true);
  expect(icon.textContent).toBe('99+');
});

it('keeps what a choice says about itself in its data attributes', () => {
  const { container } = render(
    <RadioGroup role="radiogroup" aria-label="Accounts">
      <button type="button" role="radio" aria-checked data-scope="a" data-state="ready" onClick={() => {}}>A</button>
      <button type="button" role="radio" aria-checked={false} data-scope="b" data-state="loading" onClick={() => {}}>B</button>
    </RadioGroup>,
  );
  expect([...container.querySelectorAll('[data-scope]')].map((choice) => [choice.dataset.scope, choice.dataset.state]))
    .toEqual([['a', 'ready'], ['b', 'loading']]);
});

it('leaves an empty option without a name', () => {
  const { container } = render(
    <Select aria-label="Contact" value="" onChange={() => {}}>
      <option value="" />
      <option value="b">Bob</option>
    </Select>,
  );
  const names = [...container.querySelectorAll('option')].map((option) => option.textContent.trim());
  expect(names).toContain('Bob');
  expect(names).not.toContain('undefined');
});

it('gives a wrapping label a single checkbox and reports the changed value', () => {
  const change = vi.fn();
  render(
    <CheckLabel>
      <input type="checkbox" checked={false} onChange={change} />
      Include settings
    </CheckLabel>,
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'Include settings' }));
  expect(change.mock.calls[0][0].target.checked).toBe(true);
  expect(document.querySelector('label label')).toBeNull();
});

it.each(['light', 'dark'])(
  'keeps the shared switch controlled, named and disabled in %s mode',
  async (theme) => {
    const { ToggleSwitch } = await import('../../ui/aria/sharedControls');
    const change = vi.fn();
    function Row({ disabled }) {
      const [active, setActive] = useState(false);
      return (
        <div data-theme={theme} data-controls="aria" className="setting-row-control">
          <ToggleSwitch
            active={active}
            disabled={disabled}
            label="Notifications"
            onClick={() => {
              change();
              setActive(!active);
            }}
          />
        </div>
      );
    }
    const { container, rerender } = render(<Row />);
    const track = container.querySelector('.toggle-switch');
    const input = screen.getByRole('switch', { name: 'Notifications' });
    expect(input.checked).toBe(false);
    fireEvent.click(input);
    expect(input.checked).toBe(true);
    expect(track.hasAttribute('data-selected')).toBe(true);
    fireEvent.click(input);
    expect(input.checked).toBe(false);
    expect(track.hasAttribute('data-selected')).toBe(false);
    rerender(<Row disabled />);
    fireEvent.click(input);
    expect(input.disabled).toBe(true);
    expect(change).toHaveBeenCalledTimes(2);
  },
);
