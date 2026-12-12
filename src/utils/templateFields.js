// Fill-in fields for email templates: one curly-brace syntax, English tokens in every locale.
// `{first name}`, `{name}` and `{email}` come from the recipient (compose: the first To
// recipient when the template is inserted; reply with template: the person replied to),
// `{my name}` from the sending identity and `{date}` is today in the app's date format.
// Tokens match regardless of case; an unknown `{...}` stays as typed, and a field with no value
// (no recipient yet, an identity without a name) stays literal so it can be typed by hand.
// Filling works on the plain-text body; the caller turns the result into HTML (textToHtml
// escapes it), so a filled value never becomes markup.
// Store-free (the phone's Settings > Templates imports the field list): the desktop caller passes
// `date` already formatted with the app's date setting; without one, today in the locale's form.
import { formatDateOnlyWith } from './emailDateCore.js';

export const TEMPLATE_FIELDS = ['first name', 'name', 'email', 'my name', 'date'];

export const templateFieldToken = (field) => `{${field}}`;

const localPart = (address) => String(address || '').split('@')[0];

function recipientName(recipient) {
  const name = String(recipient?.name || '').trim();
  return name || localPart(recipient?.address);
}

function recipientFirstName(recipient) {
  const name = String(recipient?.name || '').trim();
  if (!name) return localPart(recipient?.address).split(/[._+-]/)[0];
  // "Lee, Ann" is the directory form: the first name follows the comma.
  const comma = name.indexOf(',');
  const given = comma >= 0 ? name.slice(comma + 1).trim() || name.slice(0, comma) : name;
  return given.split(/\s+/)[0];
}

function fieldValues({ recipient = null, myName = '', date } = {}) {
  const hasRecipient = Boolean(recipient && (recipient.address || recipient.name));
  return {
    'first name': hasRecipient ? recipientFirstName(recipient) : '',
    name: hasRecipient ? recipientName(recipient) : '',
    email: hasRecipient ? String(recipient.address || '') : '',
    'my name': String(myName || '').trim(),
    date: typeof date === 'string' ? date
      : formatDateOnlyWith(date instanceof Date ? date : new Date(), { dateFormat: 'auto', alwaysShowYear: true }),
  };
}

/** The template text with each known field that has a value filled in. */
export function fillTemplateFields(text, context = {}) {
  if (typeof text !== 'string' || !text) return '';
  const values = fieldValues(context);
  return text.replace(/\{([^{}\n]*)\}/g, (token, inner) => {
    const key = inner.trim().replace(/\s+/g, ' ').toLowerCase();
    const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : '';
    return value ? value : token;
  });
}
