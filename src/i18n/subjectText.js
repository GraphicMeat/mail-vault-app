import { t } from '../i18n/index.js';
import { displayText } from '../utils/bidiText';
import { NO_SUBJECT } from '../utils/noSubject';

/** A subject as it is shown: cleaned, or "(No subject)" in the app's language. */
export const subjectText = (subject) => {
  const text = displayText(subject);
  return text && text !== NO_SUBJECT ? text : t('common.noSubject');
};
