// @vitest-environment jsdom
import React, { useRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useSearchScroll } from '../useSearchScroll';

afterEach(cleanup);

function List({ scope, searchRun }) {
  const rows = useRef(null);
  const controls = useSearchScroll(rows, scope, { searchRun });
  return <>
    <div ref={controls} data-testid="controls"><input defaultValue="invoice" /></div>
    <div ref={rows} data-testid="rows" />
  </>;
}

function fixture() {
  const view = render(<List scope="a" />);
  const rows = screen.getByTestId('rows');
  Object.defineProperties(rows, {
    clientHeight: { value: 300, configurable: true },
    scrollHeight: { value: 1000 },
  });
  return {
    rows,
    input: screen.getByRole('textbox'),
    hidden: () => screen.getByTestId('controls').hasAttribute('data-search-away'),
    scroll: top => fireEvent.scroll(rows, { target: { scrollTop: top } }),
    scope: scope => view.rerender(<List scope={scope} searchRun={scope} />),
  };
}

it('reveals on a small reverse scroll even far from the top, ignoring bounce and jitter', () => {
  const { scroll, hidden, input } = fixture();
  input.focus();
  scroll(-40);
  scroll(4);
  expect(hidden()).toBe(false);
  scroll(300);
  expect(hidden()).toBe(true);
  expect(document.activeElement).not.toBe(input);
  scroll(299);
  expect(hidden()).toBe(true);
  scroll(286);
  expect(hidden()).toBe(false);
  expect(input.value).toBe('invoice');
});

it('does not mistake the taller viewport clamping scrollTop for a reverse gesture', () => {
  const { rows, scroll, hidden } = fixture();
  scroll(700);
  Object.defineProperty(rows, 'clientHeight', { value: 1000 });
  scroll(0);
  expect(hidden()).toBe(true);
  fireEvent.wheel(rows, { deltaY: -20 });
  expect(hidden()).toBe(false);
});

it('restores on focus and a new search and leaves ordinary mailboxes alone', () => {
  const { rows, scroll, hidden, input, scope } = fixture();
  scroll(130);
  input.focus();
  expect(hidden()).toBe(false);
  scroll(200);
  expect(hidden()).toBe(true);
  scope('b');
  expect(hidden()).toBe(false);
  expect(rows.scrollTop).toBe(0);
  scope(null);
  scroll(300);
  expect(hidden()).toBe(false);
});
