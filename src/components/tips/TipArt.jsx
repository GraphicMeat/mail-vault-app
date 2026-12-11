import React from 'react';

/**
 * A tip's art, 180px tall: the animated WebP, or its first frame for someone
 * who asked for reduced motion (as StartupKeychainScreen does). Decorative.
 */
export function TipArt({ art, still, testId = 'tip-art' }) {
  return (
    <div className="flex justify-center mb-4">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcSet={still} />
        <img data-testid={testId} src={art} alt="" aria-hidden="true" decoding="async" width={262} height={180}
          className="h-[180px] w-auto" />
      </picture>
    </div>
  );
}
