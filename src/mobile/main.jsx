// Mobile entry (mobile.html): picks the language (the stored one, else the system's), then mounts
// the app (App.jsx).
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/fonts.css';
import './tailwind-base.css';
import './shared-ui.css';
import '../styles/mail-arrival.css';
import './mobile.css';
import App from './App.jsx';
import { startMobileLocale } from './i18n.js';
import { daemonCall } from './transport.js';
import { applyLook, watchSystemTheme } from './prefs.js';
import { useMobileStore } from './store.js';
import { watchTapHaptics } from './haptics.js';
import { watchDuo } from './duo.js';

// The shared tokens need an explicit theme before the first paint (the defaults: the system's
// light or dark); the stored preferences replace it once read. `system` then follows the system.
applyLook({ ...useMobileStore.getState().prefs, theme: document.documentElement.dataset.theme });
watchSystemTheme(() => useMobileStore.getState().prefs);
// The iPhone Duo's own layout (duo.js), before the first paint and through every fold.
watchDuo(window, document.documentElement);
// Every tap on a control ticks once (haptics.js), the desktop's own controls included.
watchTapHaptics();

// The language is picked before the first paint, so no string changes under the user at launch.
startMobileLocale(() => daemonCall('mobile.settings.get')).finally(() => {
  createRoot(document.getElementById('root')).render(<App />);
});
