// ── webcamQr: a computer's camera as the scanner ScanStep takes ──
//
// The webview's own getUserMedia; no picture is kept or leaves this function. The other device
// cycles the parts of its code, so frames are read over and over until the caller has them all.
// macOS asks once (NSCameraUsageDescription in src-tauri/Info.plist and the camera entitlement);
// the Linux webview has no camera at all, which reads as `none`.

const EVERY_MS = 120;
/** The most pixels a side of a frame handed to the decoder: a dense code still has 4 a module. */
const SIDE = 720;

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** The QR text in `frame` (`{ data, width, height }`), or null. */
async function decode(frame) {
  const { default: decodeQR } = await import('qr/decode.js');
  try {
    return decodeQR(frame);
  } catch {
    return null; // no code in this picture
  }
}

export function createWebcam({ media = navigator.mediaDevices, read = decode } = {}) {
  let stream = null;
  let video = null;
  let run = 0;

  const cancel = () => {
    run += 1;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (video) video.srcObject = null;
  };

  return {
    /** `granted`, `denied` or `none` (no camera here); shows the picture in `element`. */
    async access(element) {
      cancel();
      const mine = run;
      if (!media?.getUserMedia) return 'none';
      let opened;
      try {
        opened = await media.getUserMedia({ audio: false, video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'environment' } });
      } catch (error) {
        if (['NotAllowedError', 'SecurityError'].includes(error?.name)) return 'denied';
        if (['NotFoundError', 'OverconstrainedError', 'NotSupportedError'].includes(error?.name)) return 'none';
        throw error;
      }
      // Closed while the system asked: the camera must not stay on.
      if (mine !== run) {
        opened.getTracks().forEach(track => track.stop());
        return 'failed';
      }
      stream = opened;
      video = element;
      video.srcObject = stream;
      await video.play();
      return 'granted';
    },
    /** The text of the next QR code seen; rejects with `CANCELLED` once closed. */
    async scan() {
      const mine = run;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      for (;;) {
        if (mine !== run || !stream) throw Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' });
        // The middle square, what the page shows.
        const from = Math.min(video.videoWidth, video.videoHeight);
        if (from) {
          const side = Math.min(from, SIDE);
          canvas.width = side;
          canvas.height = side;
          ctx.drawImage(video, (video.videoWidth - from) / 2, (video.videoHeight - from) / 2, from, from, 0, 0, side, side);
          const text = await read(ctx.getImageData(0, 0, side, side));
          if (text && mine === run) return text;
        }
        await wait(EVERY_MS);
      }
    },
    async cancel() { cancel(); },
  };
}
