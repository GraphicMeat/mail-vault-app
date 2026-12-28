import React, { useEffect, useState } from 'react';

/** How long the art moves before it rests on its first frame. */
export const ART_PLAYS_MS = 60_000;

/**
 * A tip's art, 180px tall: the animated WebP, or its first frame for someone
 * who asked for reduced motion (as StartupKeychainScreen does). Decorative.
 * It rests after a minute: a lesson can stay open on screen for days, and an animated
 * picture left running can freeze the page (utils/offscreenPictures.js).
 */
export function TipArt({ art, still, testId = 'tip-art' }) {
  const [rested, setRested] = useState(null); // the art that has played its minute
  useEffect(() => {
    const timer = setTimeout(() => setRested(art), ART_PLAYS_MS);
    return () => clearTimeout(timer);
  }, [art]);
  return (
    <div className="flex justify-center mb-4">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcSet={still} />
        <img data-testid={testId} src={rested === art ? still : art} alt="" aria-hidden="true" decoding="async" width={262} height={180}
          className="h-[180px] w-auto" />
      </picture>
    </div>
  );
}
