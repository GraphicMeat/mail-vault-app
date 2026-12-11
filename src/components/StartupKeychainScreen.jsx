import React from 'react';
import { KeychainUnlockCard } from './KeychainUnlockCard';
import { useT } from '../i18n/index.js';
import unlocking from '../assets/startup/keychain-unlocking.webp';
import unlocked from '../assets/startup/keychain-unlocked.webp';
import closed from '../assets/startup/keychain-closed.webp';
import open from '../assets/startup/keychain-open.webp';

export function StartupKeychainScreen({ phase }) {
  const t = useT();
  const opening = phase === 'unlocked';

  return (
    <div
      className="relative flex h-screen items-center justify-center bg-mail-bg"
      data-window-titlebar
      data-testid="startup-keychain"
      data-phase={phase}
    >
      <link rel="preload" as="image" href={unlocked} />
      <div className="flex flex-col items-center gap-2">
        <picture key={phase}>
          <source media="(prefers-reduced-motion: reduce)" srcSet={opening ? open : closed} />
          <img
            src={opening ? unlocked : unlocking}
            alt=""
            width={560}
            height={508}
            className="h-auto w-[min(560px,90vw,90vh)] [image-rendering:pixelated]"
          />
        </picture>
        <p role="status" className="text-sm text-mail-text-muted">
          {t('app.loadingAccounts')}
        </p>
      </div>
      <KeychainUnlockCard />
    </div>
  );
}
