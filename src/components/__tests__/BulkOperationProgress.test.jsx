// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { BulkOperationProgress } from '../BulkOperationProgress';

// framer-motion is deliberately NOT mocked here. A mock written as a plain
// function drops `ref` and turns initial/animate/exit into DOM attributes, so a
// spec asserting a completed state under it asserts the attribute and believes
// it is the component. This panel needs neither, and the real library renders a
// plain div in jsdom.

const op = (over = {}) => ({
  status: 'archiving', currentPhase: 'archive', total: 100, completed: 40,
  errors: 0, type: 'archive', ...over,
});

function paint(over) {
  return render(
    <BulkOperationProgress operation={op(over)} onCancel={vi.fn()} onDismiss={vi.fn()} />
  );
}

// The panel is the only surface that reports a bulk run, and its terminal
// frames are reachable only through a store field EmailList owns privately —
// so nothing mounted this branch before: the spec that names this component
// mocks it to `() => null`, and no e2e ever drives a run to completion.
describe('BulkOperationProgress — the completion beat', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('beats the mark in Vault Emerald when the run moved mail into the vault', () => {
    const { container } = paint({ status: 'complete', completed: 100 });
    const mark = container.querySelector('.op-landed');
    expect(mark).not.toBeNull();
    expect(mark.className).toContain('bg-mail-local-tint');
    expect(mark.querySelector('svg')?.getAttribute('class')).toContain('text-mail-local');
  });

  it('offers no Cancel, and names no step, once everything is counted', () => {
    paint({ type: 'delete_everywhere', status: 'deleting', currentPhase: 'vault', completed: 99 });
    expect(screen.getByText('Removing from your vault')).toBeTruthy();
    expect(screen.getByText('Cancel')).toBeTruthy();
    cleanup();
    paint({ type: 'delete_everywhere', status: 'deleting', currentPhase: 'vault', completed: 100 });
    expect(screen.queryByText('Removing from your vault')).toBeNull();
    expect(screen.queryByText('Cancel')).toBeNull();
    expect(screen.getByText('Finishing')).toBeTruthy();
    cleanup();
    // Downloaded, not deleted yet: that run can still be stopped.
    paint({ type: 'archive_and_delete', status: 'archiving', currentPhase: 'archive', completed: 100 });
    expect(screen.getByText('Cancel')).toBeTruthy();
  });

  it('turns the panel edge emerald so the outcome reads from across the room', () => {
    const { container } = paint({ status: 'complete', completed: 100 });
    const panel = container.querySelector('.rounded-xl');
    expect(panel.className).toContain('border-mail-local');
  });

  // Custody colour is a closed vocabulary: a delete is not "server becoming
  // vault", so it must not borrow the emerald.
  it('does NOT spend custody emerald on a run that only deleted', () => {
    const { container } = paint({ status: 'complete', type: 'delete', completed: 100 });
    const mark = container.querySelector('.op-landed');
    expect(mark).not.toBeNull();
    expect(mark.className).toContain('bg-mail-success-tint');
    expect(mark.className).not.toContain('bg-mail-local-tint');
    const panel = container.querySelector('.rounded-xl');
    expect(panel.className).not.toContain('border-mail-local');
  });

  it('drops out of the custody story entirely on failure', () => {
    const { container } = paint({ status: 'error', errors: 3 });
    const mark = container.querySelector('.op-landed');
    expect(mark.className).toContain('bg-mail-danger-tint');
    expect(container.querySelector('.rounded-xl').className).toContain('border-mail-danger');
  });

  it('does not beat while the run is still going', () => {
    const { container } = paint();
    expect(container.querySelector('.op-landed')).toBeNull();
    // Mid-run the panel wears the chrome's neutral resting edge, and no
    // custody colour has landed on it. The neutral is `border-mail-strong`
    // since the elevation pass — borders carry what shadows used to — so
    // name the absent colours too, not just the neutral of the day.
    const panel = container.querySelector('.rounded-xl');
    expect(panel.className).toContain('border-mail-strong');
    expect(panel.className).not.toContain('border-mail-local');
    expect(panel.className).not.toContain('border-mail-danger');
  });

  it('still reports the counts it is there to report', () => {
    paint({ completed: 40, total: 100 });
    expect(screen.getByText('40 of 100 emails')).toBeTruthy();
    expect(screen.getByText('40%')).toBeTruthy();
  });
});

// Archive, Back up & Delete has four visible steps; the panel names each one.
describe('BulkOperationProgress — Archive, Back up & Delete steps', () => {
  afterEach(cleanup);

  const step = (status, currentPhase) => paint({ type: 'archive_backup_delete', status, currentPhase });

  it.each([
    ['archiving', 'archive', 'Phase 1/4: Downloading'],
    ['verifying', 'verify', 'Phase 2/4: Verifying'],
    ['backingUp', 'copy', 'Phase 3/4: Copying to backup drive'],
    ['deleting', 'delete', 'Phase 4/4: Deleting'],
  ])('shows %s as "%s"', (status, phase, label) => {
    step(status, phase);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('counts the backup step as a running state, with cancel available', () => {
    step('backingUp', 'copy');
    expect(screen.getByText('Cancel')).toBeTruthy();
  });

  it('spends custody emerald on the finished run, as any run that moved mail into the vault does', () => {
    vi.useFakeTimers();
    try {
      const { container } = paint({ type: 'archive_backup_delete', status: 'complete', completed: 100 });
      expect(container.querySelector('.rounded-xl').className).toContain('border-mail-local');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('native failure explanations', () => {
  afterEach(async () => {
    cleanup();
    const { setLocale } = await import('../../i18n/index.js');
    await setLocale('en');
  });

  it('translates a native service key in a non-English locale', async () => {
    const { setLocale, tErr } = await import('../../i18n/index.js');
    await setLocale('de');
    paint({ status: 'error', errors: 1, lastError: 'errors.bulkIdentityChanged' });
    expect(screen.getByText(tErr('errors.bulkIdentityChanged'))).toBeTruthy();
    expect(screen.queryByText('errors.bulkIdentityChanged')).toBeNull();
  });

  it('shows a terminal failure reason when identification failed before per-row errors', async () => {
    const { tErr } = await import('../../i18n/index.js');
    paint({ status: 'error', errors: 0, lastError: 'errors.bulkOperationFailed' });
    expect(screen.getByText(tErr('errors.bulkOperationFailed'))).toBeTruthy();
  });
});

// Delete failures are retried after the run; the chip reports none of them.
describe('BulkOperationProgress, a delete', () => {
  it.each(['delete', 'delete_everywhere'])('shows no failed count for %s', (type) => {
    paint({ type, errors: 112, status: 'deleting', total: 310, completed: 97 });
    expect(screen.queryByText(/failed/)).toBeNull();
  });
});
