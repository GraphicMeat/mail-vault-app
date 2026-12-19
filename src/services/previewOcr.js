// Text recognition for the attachment preview (Settings > Behavior > "Recognize text in previews").
// The daemon does the work: Apple Vision on macOS, Windows OCR on Windows; Linux has neither. On the
// iPhone the engine does it with Apple Vision (`mobile.ocrRecognizeLines`); Android has none.
import { send } from './transport';

// A call that did not get an answer (daemon busy or restarting, or older than the app): not a
// verdict on the platform, so the viewer may ask again later.
const FAILED = Object.freeze({ supported: false, reason: 'failed', lines: [] });

/** Whether this platform can recognize text at all: macOS and Windows, and the iPhone (whose user
 * agent says "like Mac OS X"). */
export function textRecognitionAvailable(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  return /Macintosh|Mac OS X|Windows/i.test(ua || '');
}

/**
 * Lines of text in one picture: `{ supported, reason, lines: [{ text, x, y, w, h }] }`, boxes 0..1
 * from the top left. `image` is base64 without a data: prefix. A failed call (a daemon without
 * the method, older than the app, included) answers `reason: 'failed'`: the preview stays a
 * picture, and only the daemon's own `supported: false` means the platform cannot.
 */
export async function recognizeLines(image, mime) {
  try {
    const result = await send('ocr_recognize_lines', { image, mime });
    if (!result || typeof result !== 'object') return FAILED;
    return {
      supported: !!result.supported,
      reason: result.supported ? null : (result.reason ?? 'unsupported-platform'),
      lines: Array.isArray(result.lines) ? result.lines.filter((l) => l && typeof l.text === 'string') : [],
    };
  } catch (err) {
    console.warn('[Attachment] Text recognition failed:', err);
    return FAILED;
  }
}
