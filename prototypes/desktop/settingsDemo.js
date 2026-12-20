import { settingsSystem } from './settingsSystem.js';
import { settingsRules } from './settingsRules.js';
import { settingsWorkflows } from './settingsWorkflows.js';

// All workers and records belong to one browser demo. Keep their state with
// the simulated mailbox so reloading, resetting and undoing use the same data.
export function withSettings(backend) {
  const emit = (event, payload) =>
    backend.invoke('demo_emit_event', { event, payload: structuredClone(payload) });
  const saved = (value = null) => {
    emit('demo:state', { type: 'desktop-settings' });
    return value;
  };
  const ctx = {
    backend,
    emit,
    saved,
    mail: () => backend.snapshot().messages.filter((m) => m.serverPresent || m.vaultPresent),
    rpc: (method, params) => backend.invoke('daemon_rpc', { method, params }),
  };
  function start(state) {
    return {
      system: settingsSystem(ctx, state?.system),
      rules: settingsRules(ctx, state?.rules),
      workflows: settingsWorkflows(ctx, state?.workflows),
    };
  }
  let services = start();
  const stop = () => Object.values(services).forEach((service) => service.stop?.());
  return {
    ...backend,
    exportState() {
      const state = {};
      for (const [name, service] of Object.entries(services)) state[name] = service.state;
      return { ...backend.exportState(), desktopSettings: structuredClone(state) };
    },
    restoreState(stored) {
      stop();
      const result = backend.restoreState(stored);
      services = start(structuredClone(stored.desktopSettings));
      return result;
    },
    reset() {
      stop();
      const result = backend.reset();
      services = start();
      return result;
    },
    async invoke(command, args = {}) {
      const rpc = command === 'daemon_rpc';
      const method = rpc ? args.method : command;
      const params = rpc ? args.params || {} : args;
      for (const service of Object.values(services)) {
        const answer = service.handle(method, params);
        if (answer !== undefined) return structuredClone(await answer);
      }
      return backend.invoke(command, args);
    },
  };
}
