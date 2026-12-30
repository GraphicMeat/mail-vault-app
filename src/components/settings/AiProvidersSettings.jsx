import React, { useRef, useState } from 'react';
import { useSettingsStore } from '../../stores/settingsStore';

// See aiClient.js's FALLBACK_AI_SETTINGS.
const FALLBACK_AI_SETTINGS = { enabled: false, provider: 'localGguf', endpointUrl: '', endpointModel: '', endpointConsented: false };
import { AiContextPreview } from '../ai/AiContextPreview';
import { aiErrorText, currentProvider, listProviders, generate, setEndpointKey } from '../../services/aiClient';
import { isMac } from '../../utils/shortcutParts';
import { useT } from '../../i18n/index.js';
import { DesktopViewEnv } from './DesktopViewEnv';
import { AiProvidersView } from './views/AiProvidersView';

// Apple's model is a Mac's alone. Nothing downloads a local model, so it shows only where it was picked before.
const PROVIDERS = [
  { value: 'localGguf', labelKey: 'ai.settings.providerLocalGguf' },
  { value: 'endpoint', labelKey: 'ai.settings.providerEndpoint' },
  { value: 'appleFm', labelKey: 'ai.settings.providerAppleFm' },
];
// The daemon's reasons (src-core ai.rs), in the user's words. Apple's own reason is shown as it came.
const REASONS = {
  E_AI_ENDPOINT_UNREACHABLE: 'ai.settings.status.unreachable',
  E_AI_ENDPOINT_NOT_AI: 'ai.settings.status.notAi',
  'not configured': 'ai.settings.status.notConfigured',
  'no model downloaded': 'ai.settings.status.noModel',
};
const TEST_PROMPT = 'Reply with exactly one short sentence confirming you received this.';

/**
 * Desktop's container: provider selection for every AI feature (Quick
 * Replies, AI Compose) over AiProvidersView. Its own settings section — separate from NotificationSettings.jsx, which
 * other phases own. AI features are OFF by default; nothing here reaches a
 * network until the user turns the switch on AND picks/tests a provider.
 */
export function AiProvidersSettings() {
  const t = useT();
  const aiSettings = useSettingsStore(s => s.aiSettings) || FALLBACK_AI_SETTINGS;
  const setAiSettings = useSettingsStore(s => s.setAiSettings) || (() => {});
  const provider = currentProvider(aiSettings);

  const [keyInput, setKeyInput] = useState('');
  const [keyStatus, setKeyStatus] = useState(null); // 'saved' | 'error' | null
  const [status, setStatus] = useState(null); // { available, reason } | null
  const [checking, setChecking] = useState(false);
  const [pendingTest, setPendingTest] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, text } | null

  // The check whose answer still counts: a later edit or check drops an earlier one's.
  const asked = useRef(0);

  const checkStatus = async () => {
    const mine = ++asked.current;
    setChecking(true);
    setStatus(null);
    try {
      const list = await listProviders(aiSettings.endpointUrl, { probe: provider.type === 'endpoint' });
      const found = list.find(p => p.provider === provider.type);
      if (mine === asked.current) setStatus(found ? { ...found, reason: REASONS[found.reason] ? t(REASONS[found.reason]) : found.reason } : null);
    } catch {
      if (mine === asked.current) setStatus({ available: false, reason: t('ai.settings.checkFailed') });
    } finally {
      setChecking(false);
    }
  };

  const saveKey = async () => {
    try {
      await setEndpointKey(keyInput);
      setKeyInput('');
      setKeyStatus('saved');
    } catch {
      setKeyStatus('error');
    }
  };

  // Same rule as AiComposeActions: an endpoint never consented to still asks once.
  const skipPreview = !!aiSettings.skipPreview && (provider.type !== 'endpoint' || aiSettings.endpointConsented);

  const confirmTest = async () => {
    setTestBusy(true);
    try {
      const text = await generate({ prompt: TEST_PROMPT, provider, maxTokens: 60, noMailContent: true });
      if (provider.type === 'endpoint') setAiSettings({ endpointConsented: true });
      setTestResult({ ok: true, text });
    } catch (e) {
      setTestResult({ ok: false, text: aiErrorText(e, t, e?.message || t('ai.settings.checkFailed')) });
    } finally {
      setTestBusy(false);
      setPendingTest(false);
    }
  };

  // What a check or a test said was about the provider and address it was asked of.
  const change = patch => { asked.current++; setStatus(null); setTestResult(null); setAiSettings(patch); };

  return (
    <DesktopViewEnv>
      <AiProvidersView values={{ ...aiSettings, provider: provider.type }} onChange={change}
        // The phone has no on-device model: nothing to choose.
        providers={import.meta.env.ARIA_PHONE ? null : PROVIDERS.filter(p => p.value === 'endpoint' || p.value === provider.type || (p.value === 'appleFm' && isMac()))}
        googleNote={t(import.meta.env.ARIA_PHONE ? 'mobile.ai.googleNote' : 'ai.settings.googleOnDevice')}
        keyInput={keyInput} onKeyInput={value => { setKeyInput(value); setKeyStatus(null); }} onSaveKey={saveKey} keyStatus={keyStatus}
        onCheckStatus={checkStatus} checking={checking} status={status}
        onSendTest={() => (skipPreview ? confirmTest() : setPendingTest(true))} testBusy={testBusy} testResult={testResult}
        urlPlaceholder="http://localhost:11434/v1" modelPlaceholder="llama3"
        review={<AiContextPreview
          open={pendingTest}
          text={TEST_PROMPT}
          provider={provider}
          busy={testBusy}
          onCancel={() => setPendingTest(false)}
          onConfirm={confirmTest}
        />} />
    </DesktopViewEnv>
  );
}
