import { textToHtml } from './textToHtml';
import { fillTemplateFields } from './templateFields';

// `fields`: what fillTemplateFields fills from ({ recipient, myName, date }). Filled on the plain
// text, then escaped by textToHtml, so a filled name is characters, never markup.
export function replyTemplateHtml(templateBody, fields = {}) {
  return textToHtml(fillTemplateFields(typeof templateBody === 'string' ? templateBody : '', fields));
}
