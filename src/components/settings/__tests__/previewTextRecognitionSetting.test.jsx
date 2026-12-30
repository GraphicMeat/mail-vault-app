// @vitest-environment jsdom
//
// Settings > Behavior > Attachments: "Recognize text in previews", off by
// default. The daemon recognizes text with Apple Vision (macOS) or Windows
// OCR; Linux has neither, so there the row says so and cannot be turned on.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BehaviorSettings } from '../BehaviorSettings';
import { useSettingsStore } from '../../../stores/settingsStore';
vi.mock('../DefaultMailApp', () => ({ DefaultMailApp: () => null }));

const realUA = navigator.userAgent;
const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
afterEach(() => {
  cleanup();
  setUA(realUA);
  useSettingsStore.setState({ previewTextRecognition: false });
});

it('is off by default and turns on from the Attachments section', () => {
  setUA('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15');
  expect(useSettingsStore.getState().previewTextRecognition).toBe(false);
  render(<BehaviorSettings />);
  const toggle = screen.getByTestId('toggle-preview-text-recognition');
  expect(screen.getByTestId('settings-attachments').contains(toggle)).toBe(true);
  expect(toggle.getAttribute('aria-checked')).toBe('false');

  fireEvent.click(toggle);
  expect(useSettingsStore.getState().previewTextRecognition).toBe(true);
});

it('says it is unavailable on Linux and cannot be turned on there', () => {
  setUA('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15');
  render(<BehaviorSettings />);
  const toggle = screen.getByTestId('toggle-preview-text-recognition');
  expect(toggle.disabled).toBe(true);
  expect(screen.getByText('Not available on this system.')).toBeTruthy();
  fireEvent.click(toggle);
  expect(useSettingsStore.getState().previewTextRecognition).toBe(false);
});
