import { relative } from 'node:path';
import { patch } from './patch.mjs';

// Only the browser demo supplies the shell's preview command and accepts a
// locally generated arrival. It never requests OS notification permission.
export default {
  name: 'desktop-sounds',
  enforce: 'pre',
  transform(code, id) {
    const file = relative(process.cwd(), id.split('?')[0]);
    if (file === 'src/demo/backend.js') {
      const preview = "case 'preview_notification_sound':";
      const arrival = "case ['send', 'notification'].join('_'):";
      if (!code.includes(preview) || !code.includes(arrival))
        this.error('The demo notification handlers have changed.');
      return (
        `import { playChime } from '../../prototypes/desktop/sounds.js';
        import { receiveSample } from '../../prototypes/desktop/arrival.js';\n` +
        code
          .replace(
            preview,
            `case 'demo_receive_mail': {
            if (!accountList.some(row => row.id === accountId)) throw new Error('Inbox unavailable');
            const row = receiveSample(makeMessage, messages, accountId);
            emit('demo:state', { type: 'arrival', accountId });
            return header(row);
          }
          ${preview} await playChime(args.sound);`,
          )
          .replace(arrival, `${arrival} if (args.target?.sampleArrival) await playChime(args.sound);`)
      );
    }
    if (file.endsWith('/NotificationSettings.jsx') || file.endsWith('/regular/RegularSettings.jsx'))
      return patch(code, file, [/const supportsChime = [^;]+;/, 'const supportsChime = true;']);
  },
};
