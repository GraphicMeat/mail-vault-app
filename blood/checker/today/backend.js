// What today's window asks of the made-up helper program, kept in the order asked.
import { createDemoBackend as create } from '@demo-backend';
export * from '@demo-backend';

const calls = (globalThis.__calls = []);
// And what it was told, for a program in Blood that is to see the same mail (today-scenes.mjs).
const told = (globalThis.__told = []);
// Settings a scene wants, merged into what the person chose.
function withSettings(reply) {
  const store = reply?.values?.['mailvault-settings'];
  if (!store) return reply;
  const { theme, ...state } = globalThis.__settings;
  const values = { ...reply.values, 'mailvault-settings': { ...store, state: { ...store.state, ...state } } };
  if (theme) values['mailvault-theme'] = { ...values['mailvault-theme'], state: { ...values['mailvault-theme']?.state, ...theme } };
  return { ...reply, values };
}
export function createDemoBackend(options) {
  const backend = create(options);
  return {
    ...backend,
    invoke(command, args = {}) {
      const daemon = command === 'daemon_rpc';
      const call = { via: daemon ? 'daemon' : 'shell', method: daemon ? args.method : command, params: (daemon ? args.params : args) ?? {} };
      if (!call.method.startsWith('demo_')) calls.push(JSON.parse(JSON.stringify(call)));
      let answer = backend.invoke(command, args);
      if (call.method === 'settings.get' && globalThis.__settings) answer = Promise.resolve(answer).then(withSettings);
      if (call.via === 'daemon') Promise.resolve(answer).then(result => told.push(JSON.parse(JSON.stringify({ method: call.method, params: call.params, result: result ?? null }))), () => {});
      return answer;
    },
  };
}
