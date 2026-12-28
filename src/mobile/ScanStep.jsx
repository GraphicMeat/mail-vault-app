// The camera step of "Import from computer" and "Copy settings": reads every part of one code ("Part
// 2 of 3"; a new code on the other device starts it over) and hands its frames to `onFrames`. Two
// cameras: the phone's (scanner.js, behind a page made see-through) and a computer's (`webcam`,
// services/webcamQr.js, drawn here as it reads). `magic`: the kind of code asked for; `prompt` and
// `foreignText`: what to say for it. `onCancel` closes the step.
import React, { useEffect, useRef, useState } from 'react';
import { cameraAccess, scanQr, cancelScan, openCameraSettings } from './scanner.js';
import { SETUP_MAGIC, scanUntilComplete } from './qrFrames.js';
import { Button } from '../components/ui/Button.jsx';

// The class that makes the page see-through while the phone's camera runs behind it (mobileImport.css).
const SCANNING_CLASS = 'mv-import-scanning';
const PHONE = { access: cameraAccess, scan: scanQr, cancel: cancelScan, openSettings: openCameraSettings };

const ERRORS = { denied: 'mobile.import.cameraDenied', none: 'settings.copySettings.noCamera', failed: 'mobile.import.scanFailed' };

function setScanning(on) {
  if (typeof document !== 'undefined') document.documentElement.classList.toggle(SCANNING_CLASS, on);
}

export function ScanStep({ label, webcam = null, magic = SETUP_MAGIC, prompt, foreignText, onFrames, onCancel }) {
  const camera = webcam || PHONE;
  const [progress, setProgress] = useState({ have: 0, total: 0 });
  const [notOurs, setNotOurs] = useState(false);
  const [error, setError] = useState(null); // 'denied' | 'none' | 'failed'
  // Each scan run's number: a cancelled run is over, whatever its camera answers later.
  const run = useRef(0);
  const scanning = useRef(false);
  const video = useRef(null);

  const stop = () => {
    run.current += 1;
    if (webcam) webcam.cancel();
    if (!scanning.current) return;
    scanning.current = false;
    if (webcam) return;
    setScanning(false);
    camera.cancel();
  };

  const start = async () => {
    const mine = ++run.current;
    setError(null);
    setNotOurs(false);
    setProgress({ have: 0, total: 0 });
    let access;
    try {
      access = await camera.access(video.current);
    } catch {
      access = 'failed';
    }
    if (mine !== run.current) return;
    if (access !== 'granted') {
      setError(ERRORS[access] ? access : 'failed');
      return;
    }
    scanning.current = true;
    if (!webcam) setScanning(true);
    let got = null;
    let failure = null;
    try {
      got = await scanUntilComplete({
        scan: camera.scan,
        magic,
        stopped: () => mine !== run.current,
        onProgress: (p) => {
          if (mine !== run.current) return;
          setNotOurs(p.foreign);
          if (!p.foreign) setProgress({ have: p.have, total: p.total });
        },
      });
    } catch (err) {
      failure = err?.code;
    }
    if (mine !== run.current) return;
    scanning.current = false;
    if (webcam) webcam.cancel();
    else setScanning(false);
    if (got) onFrames(got);
    else if (failure !== 'CANCELLED') setError(failure === 'CAMERA_DENIED' ? 'denied' : 'failed');
  };

  // Leaving mid-scan closes the camera and gives the page its background back.
  useEffect(() => {
    start();
    return stop;
  }, []);

  const settings = error === 'denied' && camera.openSettings;
  return (
    <section className="mv-import-scan" aria-labelledby="mv-import-scan-title">
      {webcam
        ? <video ref={video} muted playsInline hidden={!!error} aria-label={label('settings.copySettings.cameraPicture')}
            className="w-full max-w-[420px] mx-auto aspect-square object-cover rounded-lg bg-black mb-3" />
        : <div className="mv-import-scan__frame" aria-hidden="true" />}
      <div className="mv-import-scan__panel">
        <h1 id="mv-import-scan-title" className="mv-import-scan__title">{prompt}</h1>
        {error ? (
          <>
            <p className="mv-add__error" role="alert">
              {label(webcam && error === 'denied' ? 'settings.copySettings.cameraDenied' : ERRORS[error])}
            </p>
            {settings && (
              <Button variant="primary" size="touch" fullWidth className="mt-2" onClick={() => { settings().catch(() => {}); }}>
                {label('mobile.import.openSettings')}
              </Button>
            )}
            <Button variant={settings ? 'link' : 'primary'} size="touch" fullWidth={!settings} className={settings ? undefined : 'mt-2'} onClick={start}>
              {label('mobile.import.scanAgain')}
            </Button>
          </>
        ) : (
          <p className="mv-import-scan__progress" role="status" aria-live="polite">
            {progress.total > 0 ? label('mobile.import.progress', { have: progress.have, total: progress.total }) : ''}
            {notOurs && <span className="mv-import-scan__hint">{foreignText}</span>}
          </p>
        )}
        <Button variant="link" size="touch" onClick={() => { stop(); onCancel(); }}>{label('common.cancel')}</Button>
      </div>
    </section>
  );
}
