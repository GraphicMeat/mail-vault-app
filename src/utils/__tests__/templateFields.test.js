import { describe, expect, it } from 'vitest';
import { TEMPLATE_FIELDS, templateFieldToken, fillTemplateFields } from '../templateFields';

const ann = { name: 'Ann Lee', address: 'ann@example.test' };

describe('template fill-in fields', () => {
  it('lists the five fields in the one curly-brace syntax', () => {
    expect(TEMPLATE_FIELDS.map(templateFieldToken)).toEqual(['{first name}', '{name}', '{email}', '{my name}', '{date}']);
  });

  it('fills every field from the recipient, the sending identity and the date', () => {
    expect(fillTemplateFields('Hi {first name} ({name}, {email}), {my name} on {date}', { recipient: ann, myName: 'Me Myself', date: '12 Dec 2026' }))
      .toBe('Hi Ann (Ann Lee, ann@example.test), Me Myself on 12 Dec 2026');
  });

  it('matches tokens regardless of case', () => {
    expect(fillTemplateFields('{First Name} {NAME} {My Name}', { recipient: ann, myName: 'Me', date: 'd' })).toBe('Ann Ann Lee Me');
  });

  it('leaves an unknown field literal', () => {
    expect(fillTemplateFields('{company} {first name} {}', { recipient: ann, myName: 'Me', date: 'd' })).toBe('{company} Ann {}');
  });

  it('leaves recipient fields literal when there is no recipient, so they can be typed', () => {
    expect(fillTemplateFields('Hi {first name} {name} {email}, {my name} {date}', { recipient: null, myName: 'Me', date: 'today' }))
      .toBe('Hi {first name} {name} {email}, Me today');
  });

  it('falls back to the part of the address before @ when the recipient has no name', () => {
    expect(fillTemplateFields('{name} / {first name}', { recipient: { name: '', address: 'ann.lee@example.test' }, myName: 'Me', date: 'd' }))
      .toBe('ann.lee / ann');
  });

  it('takes the first name after the comma of a "Last, First" name', () => {
    expect(fillTemplateFields('{first name}', { recipient: { name: 'Lee, Ann', address: 'a@x.test' } })).toBe('Ann');
  });

  it('leaves {my name} literal when the identity has no name', () => {
    expect(fillTemplateFields('{my name}', { recipient: ann, myName: '', date: 'd' })).toBe('{my name}');
  });

  it('fills {date} with today when no date is given', () => {
    const out = fillTemplateFields('{date}', { recipient: ann, myName: 'Me' });
    expect(out).not.toBe('{date}');
    expect(out).toMatch(String(new Date().getFullYear()));
  });

  it('does not treat a filled value as a token', () => {
    expect(fillTemplateFields('{name}', { recipient: { name: '{email}', address: 'a@x.test' } })).toBe('{email}');
  });
});
