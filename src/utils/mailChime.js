// Original chimes for the phone and browser sound previews. The names come from MailVault's
// settings. No system sound files, audio requests or native calls are needed.
// Each partial is [start, duration, initial Hz, gain, final Hz].
const CHIMES = {
  Glass: [
    [0, 0.62, 880, 0.16],
    [0, 0.26, 2382, 0.045],
    [0.105, 0.72, 1318.51, 0.18],
    [0.105, 0.29, 3259, 0.03],
  ],
  Ping: [
    [0, 0.72, 1174.66, 0.22],
    [0, 0.48, 1179.66, 0.055],
    [0, 0.15, 2390, 0.035],
  ],
  Pop: [
    [0, 0.135, 340, 0.31, 1200],
    [0.01, 0.15, 510, 0.09, 1800],
  ],
  Purr: Array.from({ length: 6 }, (_, index) => [index * 0.077, 0.155, 385, 0.24, 246]),
  Tink: [
    [0, 0.29, 1760, 0.15],
    [0, 0.18, 2349, 0.07],
    [0, 0.1, 3520, 0.025],
  ],
};

let context;

export async function playChime(sound) {
  if (!Object.hasOwn(CHIMES, sound)) return;
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!Audio) throw new DOMException('AudioContext', 'NotSupportedError');
  if (!context || context.state === 'closed') context = new Audio();
  // A browser with blocked audio may leave resume() pending indefinitely.
  // Let Settings recover and offer another try from a user gesture.
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new DOMException('AudioContext', 'NotAllowedError')), 2500);
  });
  try {
    if (context.state !== 'running') await Promise.race([context.resume(), deadline]);
    const notes = CHIMES[sound];
    const duration = Math.max(...notes.map(([offset, length]) => offset + length));
    const start = context.currentTime;
    const finished = new Promise((resolve) => {
      for (const [offset, length, pitch, volume, endPitch = pitch] of notes) {
        const tone = context.createOscillator();
        const envelope = context.createGain();
        const at = start + offset;
        tone.frequency.setValueAtTime(pitch, at);
        tone.frequency.exponentialRampToValueAtTime(endPitch, at + length);
        envelope.gain.setValueAtTime(0, at);
        envelope.gain.linearRampToValueAtTime(volume, at + 0.005);
        envelope.gain.exponentialRampToValueAtTime(0.0001, at + length);
        tone.connect(envelope);
        envelope.connect(context.destination);
        tone.onended = () => {
          tone.disconnect();
          envelope.disconnect();
          if (offset + length === duration) resolve();
        };
        tone.start(at);
        tone.stop(at + length);
      }
    });
    await Promise.race([finished, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}
