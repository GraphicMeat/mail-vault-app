// The app's own path, bundled from a mail-vault-app checkout (read only): the
// schema, editorHtml and the content sync RichTextEditor.jsx runs.
import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';

export const APP = process.env.MAILVAULT_APP || '/home/user/mail-vault-app';
export const hasApp = existsSync(`${APP}/src/utils/editorHtml.js`);

export async function referenceScript() {
  const { outputFiles } = await esbuild.build({
    stdin: {
      contents: `
        import { Editor } from '@tiptap/core';
        import { editorExtensions, editorHtml } from './src/utils/editorHtml';
        import { restorePictures } from './src/utils/heavyData';
        window.appHtml = input => {
          const editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions('x'), content: '' });
          editor.chain().setMeta('addToHistory', false).setContent(restorePictures(input)).run();
          const html = restorePictures(editorHtml(editor));
          editor.destroy();
          return html;
        };`,
      resolveDir: APP,
    },
    bundle: true, write: false, format: 'iife', logLevel: 'silent',
  });
  return outputFiles[0].text;
}
