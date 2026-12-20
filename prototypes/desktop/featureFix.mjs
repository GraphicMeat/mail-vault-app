// Preview-only adaptations. Keep the shipping app and its provider bridges intact.
import { patch } from './patch.mjs';

const sampleLogo =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#9d2c49"/><path d="M22 10H13a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6h-9" stroke="white" fill="none" stroke-width="4" stroke-linecap="round"/></svg>',
  ).toString('base64');

export default {
  name: 'desktop-featureFix',
  enforce: 'pre',
  transform(code, id) {
    const replace = (from, to) => {
      if (!code.includes(from)) this.error('Feature preview adapter changed in ' + id + ': ' + from);
      return code.replace(from, to);
    };
    if (id.endsWith('/prototypes/desktop/Desktop.jsx')) return "import './featureFix.css';\n" + code;
    if (id.endsWith('/src/services/workflows/folderOps.js')) {
      // A folder operation on the current mailbox can return before the
      // native sync worker would publish the new tree. Re-read the local LIST.
      return replace(
        'await s.activateAccount(accountId, nextMailbox);',
        `$&
        const account=s.accounts.find(a=>a.id===accountId);
        if (!account || isGraphAccount(account)) return;
        const { mailboxes }=await api.loadMailboxes(account,{force:true});
        const { useMailStore }=await import('./boundStore');
        useMailStore.setState(current=>({
          ...(current.activeAccountId===accountId && {mailboxes}),
          accountMailboxes:{...current.accountMailboxes,[accountId]:mailboxes}
        }));`,
      );
    }
    if (id.endsWith('/src/demo/aria/examples.js')) {
      code = replace("def: { query: 'invoice' }", "def: new URLSearchParams(location.search).get('action')==='saved-rules' ? {query:'invoice',subject:'Statement',excludeTerms:['void']} : {query:'invoice'}");
      // The real renderer consumes the scanner's data attributes at click time.
      return replace(
        '">\' +\n      link.textContent',
        '" data-link-alert="red" title="The displayed domain differs from the destination.">\' +\n      link.textContent',
      );
    }
    if (id.endsWith('/src/demo/runtime.js')) {
      return replace(
        "interactiveLessons: new URLSearchParams(globalThis.location?.search).get('layout') === 'phone'",
        'interactiveLessons: true',
      );
    }
    if (id.endsWith('/src/demo/backend.js')) {
      return patch(
        code,
        id,
        [
          'const lessons = new Map();',
        `$&
        const scene = new URLSearchParams(globalThis.location?.search).get('action');
        const seedLessons=()=>{if(scene==='offer'||scene==='lesson'){
          const id=scene==='lesson'?'tip:1':'offer:sample';
          lessons.set(id,{id, kind:scene==='lesson'?'tip':'free-nudge', atMs:now(), seen:false, dismissed:false});
        }};
        seedLessons();`,
        ],
        ['reset: () => { lessons.clear();', '$& seedLessons();'],
        [
          "if (method === 'lifecycle.dismiss') lessons.delete",
          "if (method === 'lifecycle.mark_seen' && lessons.has(args.params?.id)) lessons.get(args.params.id).seen = true;\n        $&",
        ],
        [
          "if (method === 'lifecycle.sync') return { rows: clone([...lessons.values()]) };",
          "if (method === 'lifecycle.sync') return { rows: clone([...lessons.values()].filter(r=>r.kind==='tip'||!args.params?.state?.billingProfile?.premiumAccess)) };",
        ],
      );
    }
    if (id.endsWith('/src/components/email/BimiLogo.jsx')) {
      return replace(
        "const auth = email?.authenticationResults || '';",
        "const auth = email?.authenticationResults || (domain==='sizzlemedia.co' ? 'sample: sizzlemedia.co' : '');",
      );
    }
    if (id.endsWith('/prototypes/desktop/backend.js')) {
      return replace(
        'const params = rpc ? args.params || {} : args;',
        `$&
        if(method==='bimi_logo')return {logo: params.domain==='sizzlemedia.co' && params.authenticationResults==='sample: sizzlemedia.co' ? '${sampleLogo}' : null};`,
      );
    }
  },
};
