// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ComposeBubble } from '../compose/ComposeBubble';
import { t } from '../../i18n';

afterEach(cleanup);
const show = (initialData, props = {}) => render(
  <ComposeBubble window={{ id: 'w', mode: 'new', minimized: true, initialData }} onRestore={vi.fn()} onDiscard={vi.fn()} onRetryCleanup={vi.fn()} {...props} />);

describe('a minimized compose window', () => {
  it('names its recipients without the comma the field ends with', () => {
    show({ subject: 'Hi', to: 'a@x.test, b@x.test, ' });
    expect(screen.getByText('a@x.test, b@x.test')).toBeTruthy();
  });
  it('restores from the keyboard, and its X says what it does', () => {
    const onRestore = vi.fn(); const onDiscard = vi.fn();
    show({ subject: '', to: '' }, { onRestore, onDiscard });
    fireEvent.keyDown(screen.getByRole('button', { name: t('compose.newMessage') }), { key: 'Enter' });
    expect(onRestore).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: t('common.discard') }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });
});
