// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const undoLastAction = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../services/workflows/messageMutations', () => ({ undoLastAction }));
import { useMailStore } from '../../stores/mailStore';
import { useFocusStore } from '../../stores/focusStore';
import { watchShake } from '../shake';

// The shells send `mv-shake` (Shake.swift, ShakeDetector.kt). A shake the page leaves alone is the
// system's: on an iPhone, its own "Undo Typing".
let stop, send;
beforeEach(() => {
  document.body.innerHTML = '<button id="row">Mail</button><input id="field"><button data-testid="undo-send-btn">Undo</button>';
  undoLastAction.mockClear();
  send = vi.fn();
  document.querySelector('[data-testid=undo-send-btn]').addEventListener('click', send);
  stop = watchShake();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  useMailStore.setState({ pendingSend: null });
  useFocusStore.setState({ endsAt: null });
});

const shake = () => {
  const event = new Event('mv-shake', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

it('takes back the last mail action',  () => {
  expect(shake()).toBe(true);
  expect(undoLastAction).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it('takes back the message being sent, as its toast does', () => {
  useMailStore.setState({ pendingSend: { id: 1 } });
  expect(shake()).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(undoLastAction).not.toHaveBeenCalled();
});

it('leaves the shake to the system while typing', () => {
  document.getElementById('field').focus();
  expect(shake()).toBe(false);
  expect(undoLastAction).not.toHaveBeenCalled();
});

it('does nothing to the mail behind a new message or a question', () => {
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>');
  expect(shake()).toBe(false);
  expect(undoLastAction).not.toHaveBeenCalled();
});

it('does nothing while a Focus session covers the app', () => {
  useFocusStore.setState({ endsAt: Date.now() + 1000 });
  shake();
  expect(undoLastAction).not.toHaveBeenCalled();
});
