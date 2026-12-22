// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog } from '../../components/ui/Dialog';
import { Sheet } from '../../ui/mail/Sheet';

afterEach(cleanup);

const surfaces = [
  ['Dialog', (onClose) => <Dialog open onClose={onClose} title="T"><input aria-label="name" /></Dialog>, () => screen.getByRole('dialog').parentElement],
  ['Sheet', (onClose) => <Sheet title="T" onClose={onClose}><input aria-label="name" /></Sheet>, () => document.querySelector('.desk-sheet')],
];

describe.each(surfaces)('%s backdrop', (_name, make, backdrop) => {
  const open = () => {
    const onClose = vi.fn();
    render(make(onClose));
    return onClose;
  };

  it('closes on a click', () => {
    const onClose = open();
    fireEvent.mouseDown(backdrop());
    fireEvent.click(backdrop(), { detail: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // The opener was double-clicked: its second click lands on the backdrop.
  it('stays open for the second click of a double click', () => {
    const onClose = open();
    fireEvent.mouseDown(backdrop(), { detail: 2 });
    fireEvent.click(backdrop(), { detail: 2 });
    expect(onClose).not.toHaveBeenCalled();
  });

  // A text selection swept out of the panel: the click fires on the common ancestor.
  it('stays open when the press began inside the panel', () => {
    const onClose = open();
    fireEvent.mouseDown(screen.getByLabelText('name'));
    fireEvent.click(backdrop(), { detail: 1 });
    expect(onClose).not.toHaveBeenCalled();
  });
});
