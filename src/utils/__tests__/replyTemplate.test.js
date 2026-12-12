import { describe, expect, it } from 'vitest';
import { replyTemplateHtml } from '../replyTemplate';

describe('reply template insertion', () => {
  it('escapes template text and keeps line breaks before the separately quoted message', () => {
    expect(replyTemplateHtml('Hello <script>alert(1)</script>\nThanks & regards'))
      .toBe('<p>Hello &lt;script&gt;alert(1)&lt;/script&gt;</p><p>Thanks &amp; regards</p>');
  });

  it('keeps empty templates empty', () => {
    expect(replyTemplateHtml('')).toBe('');
  });
});

describe('reply template fill-in fields', () => {
  it('fills fields from the person replied to and escapes the filled values', () => {
    expect(replyTemplateHtml('Hi {first name} & {name}', { recipient: { name: '<b>Ann</b> Lee', address: 'a@x.test' }, myName: 'Me', date: 'd' }))
      .toBe('<p>Hi &lt;b&gt;Ann&lt;/b&gt; &amp; &lt;b&gt;Ann&lt;/b&gt; Lee</p>');
  });
});
