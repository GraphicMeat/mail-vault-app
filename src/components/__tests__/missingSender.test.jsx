// @vitest-environment jsdom
// Mail with no From: every place that names its sender says so by word, never the parsers' stand-in address.
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { correspondentName, groupByCorrespondent, senderLine } from '../../utils/emailParser';
import { originalHtml } from '../../utils/replyQuote';
import { ChatTopicsList } from '../ChatTopicsList';
import { AuthDetailPopover } from '../email/EmailHeaderComponent';
import { OriginalEmailModal } from '../email/OriginalEmailModal';

const none = { name: 'Unknown', address: 'unknown@unknown.com' };
const spoof = { name: 'Bank', address: 'unknown@unknown.com' };
const mail = (from) => ({ uid: 1, from, to: [{ address: 'me@x.test' }], subject: 'Hi', date: '2026-12-01T10:00:00Z', text: 'Body', attachments: [] });
const page = () => document.body.textContent;
afterEach(cleanup);

it('writes a sender line, and a masked one', () => {
  expect(senderLine({ name: 'Ann', address: 'ann@x.test' })).toBe('Ann <ann@x.test>');
  expect(senderLine({ address: 'ann@x.test' })).toBe('ann@x.test');
  expect(senderLine('Ann <ann@x.test>')).toBe('Ann <ann@x.test>');
  expect(senderLine(none)).toBe('Unknown');
  expect(senderLine(undefined)).toBe('Unknown');
  expect(senderLine(spoof)).toBe('Bank <unknown@unknown.com>');
  expect(senderLine({ name: 'Ann', address: 'ann@x.test' }, (value, kind) => kind)).toBe('name <email>');
});

it('names it in the chat, with no address under the name', () => {
  const [missing] = groupByCorrespondent([mail(none)], 'me@x.test').values();
  expect(correspondentName(missing)).toBe('Unknown');
  render(<ChatTopicsList correspondent={missing} topics={[]} onBack={() => {}} onSelectTopic={() => {}} />);
  expect(page()).toContain('Unknown');
  expect(page()).not.toContain('unknown@unknown.com');
  cleanup();
  const [bank] = groupByCorrespondent([mail(spoof)], 'me@x.test').values();
  render(<ChatTopicsList correspondent={bank} topics={[]} onBack={() => {}} onSelectTopic={() => {}} />);
  expect(page()).toContain('unknown@unknown.com');
});

it('names it in the original, the sender details and a quote', () => {
  render(<OriginalEmailModal email={mail(none)} onClose={() => {}} />);
  expect(page()).not.toContain('unknown@unknown.com');
  cleanup();
  render(<AuthDetailPopover email={mail(none)} verdict={{ issues: [] }} anchorRect={null} onClose={() => {}} />);
  expect(page()).toContain('Unknown');
  expect(page()).not.toContain('unknown@unknown.com');
  expect(originalHtml(mail(none), 'x')).toContain('From: Unknown<br>');
  expect(originalHtml(mail({ name: 'Ann', address: 'ann@x.test' }), 'x')).toContain('From: Ann &lt;ann@x.test&gt;<br>');
});

it.each(['email/FullViewEmailModal.jsx', 'TimeCapsule.jsx', 'settings/CleanupSettings.jsx'])('%s writes its From line by the same rule', (file) => {
  const source = readFileSync(resolve('src/components', file), 'utf8');
  expect(source).toMatch(/senderLine\(email\.from/);
  expect(source).not.toMatch(/<\$\{(pa\()?email\.from/);
});
