// @vitest-environment jsdom
//
// Some senders put the HTML source in the text/plain part. The chat view's
// last-message line read it as text and showed `<html> <head> <style …`.
import { describe, it, expect } from 'vitest';
import { getPreview } from '../emailParser';

describe('getPreview', () => {
  it('reads a text part holding HTML source as its text', () => {
    const text = '<html>\n<head>\n<style type="text/css">html, body { background-color: #fbfbfb; }</style>\n</head>\n<body><p>Primename apie mokejima</p></body>\n</html>';
    expect(getPreview({ text }, 200)).toBe('Primename apie mokejima');
  });

  it('keeps plain text that only mentions a tag', () => {
    expect(getPreview({ text: 'Use <b> for bold' }, 200)).toBe('Use <b> for bold');
  });
});
