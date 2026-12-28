import encodeQR from 'qr';

// "Copy settings to another device" without a daemon or a camera: a code of this tab, a camera that
// reads it, and one sample bundle behind it. Only the sample password opens it.
const FRAMES = ['MVQS1:5e771465:1/2:c2FtcGxl', 'MVQS1:5e771465:2/2:Y29kZQ'];

const sample = ([first]) => ({
  accounts: [
    { id: 'other-1', email: first.email },
    { id: 'other-2', email: 'not-here@example.test' },
  ],
  accountSettings: {
    signatures: { 'other-1': { enabled: true, text: 'Sent from my other device' }, 'other-2': { enabled: true, text: 'Elsewhere' } },
  },
  appSettings: {
    listDensity: 'compact',
    emailTemplates: [{ id: 'copied', name: 'Copied from my phone', subject: 'Thank you', body: 'Thank you for the files.' }],
  },
  appConfig: {},
});

export async function settingsCode(method, params, backend) {
  if (method === 'transfer.settings_qr') return { frames: FRAMES.map((text) => encodeQR(text, 'svg')), count: FRAMES.length, leftOut: [] };
  if (method === 'transfer.apply_config') return { viewIds: {} };
  if (params.password !== 'demo-transfer') throw new Error('E_TRANSFER_DECRYPT');
  return sample((await backend.invoke('accounts.list')).accounts);
}

export function sampleSettingsCamera() {
  let index = 0;
  return {
    async access() {
      index = 0;
      return 'granted';
    },
    async scan() {
      await new Promise((resolve) => setTimeout(resolve, 420));
      return FRAMES[index++ % FRAMES.length];
    },
    async cancel() {},
  };
}
