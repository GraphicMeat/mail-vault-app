// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { t } from '../../../i18n';

const copy = vi.hoisted(() => ({ openSettingsCode: vi.fn(), reviewSettings: vi.fn(), applySettingsCode: vi.fn() }));
vi.mock('../../../services/workflows/copySettings', () => copy);
import { SettingsScanModal } from '../SettingsScanModal';

const frame = (i, n, magic = 'MVQS1') => `${magic}:deadbeef:${i}/${n}:QUJD${i}`;
let texts;
let webcam;
let access;
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  texts = [];
  access = 'granted';
  webcam = { access: vi.fn(async () => access), cancel: vi.fn(async () => {}), scan: vi.fn(() => (texts.length ? Promise.resolve(texts.shift()) : new Promise(() => {}))) };
  copy.reviewSettings.mockReturnValue({
    missing: ['gone@example.test'],
    parts: [{ id: 'templates', count: 2, replaces: [] }, { id: 'signatures', count: 1, replaces: ['a@example.test'] }, { id: 'app', count: 1, replaces: true }],
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const accounts = [{ id: 'a', email: 'a@example.test' }];
const button = key => screen.getByRole('button', { name: t(key) });
async function open(props = {}) {
  await act(async () => { render(<SettingsScanModal accounts={accounts} onClose={() => {}} webcam={webcam} {...props} />); });
}
async function unlock() {
  fireEvent.change(screen.getByLabelText(t('settings.copySettings.enterPassword')), { target: { value: 'correct horse battery' } });
  await act(async () => { fireEvent.click(button('common.continue')); });
}

it('scans, unlocks, shows what would be replaced and copies only what is ticked', async () => {
  texts = [frame(2, 2), frame(1, 2)];
  const reload = vi.fn();
  copy.openSettingsCode.mockResolvedValue({ b: 1 });
  copy.applySettingsCode.mockResolvedValue({ settingsError: false, aiKeyError: false, contactsError: false });
  await open({ reload });
  expect(webcam.cancel).toHaveBeenCalled();
  await unlock();
  expect(copy.openSettingsCode).toHaveBeenCalledWith({ password: 'correct horse battery', frames: [frame(1, 2), frame(2, 2)] });
  expect(copy.applySettingsCode).not.toHaveBeenCalled();
  expect(screen.getByText(/a@example\.test/).textContent).toContain(t('settings.copySettings.replaces'));
  expect(screen.getByText(/gone@example\.test/)).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(t('settings.copySettings.part.app')) }));
  await act(async () => { fireEvent.click(button('settings.copySettings.copy')); });
  expect(copy.applySettingsCode).toHaveBeenCalledWith({ b: 1 }, { chosen: ['templates', 'signatures'], accounts });
  fireEvent.click(button('common.done'));
  expect(reload).toHaveBeenCalledTimes(1);
});

it('says a set-up code is the other kind of code', async () => {
  texts = [frame(1, 2, 'MVQR1')];
  await open();
  expect(screen.getByText(t('settings.copySettings.otherCode'))).toBeTruthy();
});

it('keeps the scanned code after a wrong password', async () => {
  texts = [frame(1, 1)];
  copy.openSettingsCode.mockRejectedValue(new Error('E_TRANSFER_DECRYPT'));
  await open();
  await unlock();
  expect(screen.getByRole('alert').textContent).toBe(t('mobile.import.badPassword'));
  expect(screen.getByLabelText(t('settings.copySettings.enterPassword'))).toBeTruthy();
});

it('says so where there is no camera, or it is not allowed', async () => {
  access = 'none';
  await open();
  expect(screen.getByRole('alert').textContent).toBe(t('settings.copySettings.noCamera'));
  access = 'denied';
  await act(async () => { fireEvent.click(button('mobile.import.scanAgain')); });
  expect(screen.getByRole('alert').textContent).toBe(t('settings.copySettings.cameraDenied'));
});

it('turns the camera off when closed mid-scan', async () => {
  const onClose = vi.fn();
  await open({ onClose });
  webcam.cancel.mockClear();
  fireEvent.click(button('common.cancel'));
  expect(webcam.cancel).toHaveBeenCalled();
  expect(onClose).toHaveBeenCalled();
});
