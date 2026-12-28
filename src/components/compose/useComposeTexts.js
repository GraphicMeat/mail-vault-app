import { useMemo } from 'react';
import { htmlToText } from '../../utils/editorHtml';
import { shortenPictures } from '../../utils/heavyData';

/** How many pictures a body shows: one with a picture and no words is not empty. */
export const pictureCount = html => (html || '').split('<img').length - 1;

/** What compose works out of its HTML on every render, once per change of that HTML. */
export function useComposeTexts({ body, quotedHtml, contextHtml }) {
  return {
    bodyText: useMemo(() => htmlToText(body), [body]),
    quotedText: useMemo(() => htmlToText(quotedHtml), [quotedHtml]),
    shortQuote: useMemo(() => shortenPictures(quotedHtml), [quotedHtml]),
    shortContext: useMemo(() => shortenPictures(contextHtml), [contextHtml]),
  };
}
