import { fontsRender } from '../service';
import { installedFonts } from '../../../services/fontService';
import { fontSourcesOf, mailFontFamilies } from '../../../utils/mailFonts';

const PREPARE_CAP_MS = 300;

/**
 * Before render.open: hands the worker the installed families this mail is
 * written in, read off the pre-pass document exactly as the iframe reads its own
 * (fontSourcesOf), so the first layout already uses them. The others are never
 * downloaded for a mail: the fallback draws. Never throws, and holds the body
 * back for PREPARE_CAP_MS at most: past it the work carries on, registering what
 * is installed whenever it finishes, which makes the worker rebuild the open doc.
 */
export async function prepareMailFonts(doc) {
  let named;
  try { named = mailFontFamilies(...fontSourcesOf(doc)); } catch { return; }
  if (!named.length) return;
  const work = (async () => {
    const have = await installedFonts();
    const installed = named.filter(family => have.includes(family));
    if (installed.length) await fontsRender(installed);
  })().catch(() => {});
  let timer;
  const cap = new Promise(resolve => { timer = setTimeout(resolve, PREPARE_CAP_MS); });
  await Promise.race([work, cap]);
  clearTimeout(timer);
}
