import { resolve } from 'node:path';
import { patch } from './patch.mjs';

// Only the prototype's phone route gets the mobile engine's offline and
// index controls. The desktop route keeps the original StorageView.
export default {
  name: 'demo-mobile-storage',
  enforce: 'pre',
  resolveId(source) {
    if (source === '../../ui/mail/MobileStorage') return resolve('prototypes/desktop/MobileStorage.jsx');
  },
  transform(code, id) {
    if (id.endsWith('/src/components/email/AttachmentPreviewDialog.jsx')) {
      // The preview has its own text selection toggle, independent of indexing.
      // Only recognize the actual fixture bytes, never another image with the same name.
      const recognition = 'const recognizing = recognizeText && textRecognitionAvailable();';
      if (!code.includes(recognition)) this.error('The attachment preview recognition control changed.');
      return (
        `import { hotelCard, recognizeHotelCard } from '${resolve('prototypes/desktop/hotelCard.js')}';\n` +
        patch(
          code,
          id,
          [
            recognition,
            `const sample = globalThis.__MV_PHONE__ && kind === 'image' && content && content === hotelCard()?.content;
            const available = !!sample || textRecognitionAvailable();
            const recognizing = recognizeText && available;`,
          ],
          ['onRecognize={recognizeLines}', 'onRecognize={sample ? recognizeHotelCard : recognizeLines}'],
          ['recognizeAvailable={textRecognitionAvailable()}', 'recognizeAvailable={available}'],
        )
      );
    }
  },
};
