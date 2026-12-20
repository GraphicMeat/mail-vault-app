import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep the same screen sizes, safe areas, orientation and camera simulation
// as the app's own device preview. Only the surrounding controls differ.
function frame() {
  const page = readFileSync(resolve('src/demo/mobile.html'), 'utf8');
  return page
    .replace("['device', 'rotate', 'layout', 'screen']", "['device', 'rotate', 'layout', 'screen', 'camera']")
    .replace('safe = box ?', 'safe = box && !noInset || box && !spec.camera ?')
    .replace(
      "history.replaceState(history.state, '', here);",
      "history.replaceState(history.state, '', here);window.dispatchEvent(new CustomEvent('demo-device'));",
    )
    .replace('iPhone Duo folded', 'Duo folded')
    .replace('iPhone Duo open', 'Duo open')
    .replace('>Landscape</button>', '>Rotate</button>')
    .replace(
      '<nav aria-label="Device">',
      `<nav aria-label="Device">
      <button id="tests">Test center</button>
      <select id="mobile-os" aria-label="Mobile system preview">
        <option value="ios">iOS / iPadOS</option>
        <option value="android">Android</option>
      </select>
      <select id="scene" aria-label="Demo">
        <option value="">Inbox</option>
        <option value="test=checks">33 review checks</option>
        <option value="test=settings">202 settings</option>
        <option value="test=features">69 features</option>
        <option value="test=simulations">Simulations</option>
        <option value="test=profiles">Profiles</option>
        <option value="action=compose">Compose</option>
        <option value="action=scheduled">Scheduled</option>
        <option value="panel=dates&loaded=36">Partially loaded</option>
        <option value="panel=search">Search</option>
        <option value="panel=search&picker=tags">Search by tag</option>
        <option value="panel=search&picker=history">Recent searches</option>
        <option value="panel=search&picker=date">Search by date</option>
        <option value="settings=mail-preferences&section=notifications">New mail sound</option>
        <option value="test=alerts">Sample delivery</option>
        <option value="panel=dates">Select by date</option>
        <option value="panel=filters">Filters and view</option>
        <option value="thread=launch">Three emails</option>
        <option value="thread=brand-refresh">Ten emails</option>
        <option value="page=contacts">Contacts</option>
        <option value="page=notes">Notes to Self</option>
        <option value="page=insights">Insights</option>
        <option value="settings=appearance&section=window">Window settings</option>
        <option value="settings=appearance&section=sidebar">Sidebar settings</option>
        <option value="settings=appearance&section=quick-actions">Quick actions</option>
        <option value="settings=mail-preferences">Mail preferences</option>
        <option value="settings=storage">Mail storage</option>
        <option value="settings=storage&section=search-index&label=settings.searchIndex.bodies">Search index</option>
        <option value="settings=accounts&section=devices">Device setup</option>
        <option value="settings=mail-preferences&section=behavior&label=settings.behavior.defaultMail.title">Default email app</option>
        <option value="settings=mail-preferences&section=behavior&label=tips.setting.label">Daily tips</option>
        <option value="settings=help&label=settings.lessons.title">Lessons</option>
        <option value="settings=storage&label=settings.storage.dangerZone">Danger Zone</option>
      </select>`,
    )
    .replace(
      '</nav>',
      `<button id="inset" type="button" aria-label="Camera inset">Inset</button>
      <button id="theme"  type="button">Light mode</button>
      <a href="../" target="_top">Screenshot guide</a>
      <a id="open" target="_blank" rel="noopener">Open full size ↗</a>
    </nav>`,
    )
    .replace(
      '</style>',
      `body {background:#202125;color:#f5f5f7}
      nav{align-items:center;background:#17171a;gap:4px;padding:9px 14px;box-shadow:0 1px #ffffff20;z-index:1}
      nav a,nav button,nav select{padding:9px 12px;border:0;border-radius:9px;text-decoration:none;background:transparent;color:#d9d9df;line-height:1.2;font:500 13px/1.2 system-ui}
      nav select{border:1px solid #ffffff24;background:#29292c;color:white;min-width:170px;margin-right:8px;cursor:pointer;color-scheme:dark}
      nav button[aria-pressed=true]{background:#e8e8ec;color:#19191b}
      nav button[disabled]{display:none}
      nav a:hover,nav button:hover:not([aria-pressed=true]){background:#ffffff12}
      nav a:focus-visible,nav select:focus-visible{outline:2px solid #97c5ff}
      nav #size{margin:0 12px;text-align:center}
      nav #tests{background:#f6f6f7;color:#171719;font-weight:620}
      nav #tests:hover{background:#dfdfe5}
      nav #open{color:#9bc6ff}
      nav{flex-wrap:wrap} nav select{max-width:180px}
      nav #mobile-os{min-width:0;width:116px;margin-right:0}
      body[data-device="desktop"] #mobile-os{display:none}
      @media(max-width:1280px){nav #size{display:none}nav a,nav button,nav select{padding:8px}}
      main{position:relative}
      #screen{box-shadow:0 0 0 8px #08080a,0 16px 42px #0005}
      @media(max-width:1120px){nav #size{display:none}nav a,nav button,nav select{padding:8px}}
      @media(max-width:700px){nav{padding:6px}nav #open{display:none}nav button{min-height:36px}nav select{min-width:0}}
    </style>`,
    )
    .replace(
      "params.get('layout') === 'full' || navigator.maxTouchPoints > 1",
      "params.get('layout') === 'full'",
    )
    .replace(
      'if (frame.src !== url.href) frame.src = url.href;',
      `
      const inset = document.getElementById('inset');
      const android = new URL(location.href).searchParams.get('os') === 'android' && spec;
      document.querySelector('nav [data-device="iphone"]').textContent = android ? 'Phone' : 'iPhone';
      document.querySelector('nav [data-device="ipad"]').textContent = android ? 'Tablet' : 'iPad';
      inset.disabled=!spec?.camera;
      inset.setAttribute('aria-pressed',String(!noInset));
      const current = new URL(frame.contentWindow?.location.href || 'about:blank');
      const requested = new URL(url.href);
      current.searchParams.delete('theme');
      requested.searchParams.delete('theme');
      if (current.href !== requested.href) frame.src = url.href;
    `,
    )
    .replace(
      "document.getElementById('size').textContent",
      `
      document.getElementById('open').href=url.href;
      document.getElementById('size').textContent`,
    )
    .replace(
      "const button = event.target.closest('button');",
      "const button = event.target.closest('button[data-device],#rotate');",
    )
    .replace(
      "frame.addEventListener('load', applySafe);",
      `
      let noInset=params.get('camera')==='off';
      document.getElementById('inset').onclick=()=>{
        noInset=!noInset;
        const here=new URL(location.href);
        if(noInset)here.searchParams.set('camera','off');else here.searchParams.delete('camera');
        history.replaceState(history.state,'',here);
        show();
      };
      const scene=document.getElementById('scene');
      const os=document.getElementById('mobile-os');
      os.value=params.get('os')==='android'?'android':'ios';
      os.onchange=async()=>{
        await frame.contentWindow.__MAILVAULT_DEMO__?.flush();
        const here=new URL(location.href);
        here.searchParams.set('os',os.value);
        history.replaceState(history.state,'',here);
        show();
      };
      window.addEventListener('demo-closed',()=>{scene.selectedIndex=0});
      const theme=document.getElementById('theme');
      document.getElementById('tests').onclick=()=>{
        frame.contentWindow.dispatchEvent(new frame.contentWindow.CustomEvent('demo-tests'));
      };
      const scenarios=['thread','panel','picker','settings','section','page','test','action','loaded','label','tier','review','onboarding','source','reader'];
      const value=new URLSearchParams();
      for(const key of scenarios)if(params.has(key))value.set(key,params.get(key));
      scene.value=value.toString();
      if(scene.selectedIndex<0)scene.add(new Option('Current test',value.toString(),true,true));
      scene.onchange=()=>{
        const here=new URL(location.href);
        for(const key of scenarios)here.searchParams.delete(key);
        for(const [key,val] of new URLSearchParams(scene.value))here.searchParams.set(key,val);
        history.replaceState(history.state,'',here);
        show();
        if(here.searchParams.has('test'))frame.contentWindow.dispatchEvent(new frame.contentWindow.CustomEvent('demo-tests',{detail:here.searchParams.get('test')}));
      };
      const observer=new MutationObserver(syncTheme);
      function syncTheme(){
        const current=frame.contentDocument?.documentElement?.dataset.theme;
        theme.textContent=current==='dark'?'Light mode':'Dark mode';
      }
      theme.onclick=()=>{
        const next=frame.contentDocument.documentElement.dataset.theme==='dark'?'light':'dark';
        const here=new URL(location.href);
        here.searchParams.set('theme',next);
        history.replaceState(history.state,'',here);
        frame.contentWindow.__MAILVAULT_DEMO__?.setTheme(next);
        const full=new URL(frame.src);
        full.searchParams.set('theme',next);
        document.getElementById('open').href=full.href;
      };
      frame.addEventListener('load',()=>{
        applySafe();
        observer.disconnect();
        const root=frame.contentDocument?.documentElement;
        if(root)observer.observe(root,{attributes:true,attributeFilter:['data-theme']});
        syncTheme();
      });
    `,
    );
}

export default {
  name: 'desktop-devices',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('/src/demo/deviceKeyboard.js')) {
      // Modal dialogs are in the browser's top layer. The simulated keyboard
      // must belong to the active sheet as well or its keys become inert.
      return code
        .replace("node?.tagName === 'INPUT' &&", "node?.tagName === 'INPUT' && !node.readOnly &&")
        .replace(
          "viewport.dispatchEvent(new Event('resize'));",
          `
          viewport.dispatchEvent(new Event('resize'));
          if (open && field.closest('.settings-window')) {
            const bounds = field.getBoundingClientRect();
            if (bounds.bottom > viewport.height - 16 || bounds.top < 0)
              field.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
          }`,
        )
        .replace(
          'const open = typing(doc.activeElement);',
          `
          const field = doc.activeElement;
          const open = typing(field) && (!field.closest('.settings-search') || editedSearch === field);
          // A button receiving focus on pointerdown must stay under the finger
          // until click. Resizing here would cancel the original tap.
          if (!open && pressing) return;`,
        )
        .replace("key('space', ' ', 'space')", "key('Done', 'dismiss', 'wide') + key('space', ' ', 'space')")
        .replace(
          "if (text === 'delete')",
          "if (text === 'dismiss') return doc.activeElement?.blur();\n    if (text === 'delete')",
        )
        .replace(
          "doc.addEventListener('focusin', layout);",
          `
          let pressing = false, editedSearch;
          doc.addEventListener('pointerdown', event => {
            pressing = !board.hidden && !!event.target.closest('.settings-window, [role=option]');
            if (event.target.closest('.settings-search input')) {
              editedSearch = event.target;
              if (editedSearch === doc.activeElement) layout();
            }
          }, true);
          doc.addEventListener('focusout', event => {
            if (event.target === editedSearch) editedSearch = undefined;
          });
          const release = () => {
            if (!pressing) return;
            pressing = false;
            setTimeout(layout);
          };
          doc.addEventListener('pointerup', () => setTimeout(release), true);
          doc.addEventListener('pointercancel', release, true);
          doc.addEventListener('focusin', layout);
          // A hardware Return also completes a field on the simulated phone.
          // A combobox keeps focus until the highlighted account is chosen.
          doc.addEventListener('submit', event => {
            const field = doc.activeElement;
            if (event.target.closest('.fields-settings') && field?.form === event.target)
              field.blur();
          }, true);
        `,
        )
        .replace(
          'board.hidden = !open;',
          `
        const owner = doc.activeElement?.closest('dialog[open]') || doc.body;
        if (owner !== board.parentNode) owner.appendChild(board);
        board.hidden = !open;`,
        )
        .replace(
          "else if (text === 'return') doc.execCommand(doc.activeElement?.tagName === 'INPUT' ? 'insertText' : 'insertParagraph', false, '');",
          `else if (text === 'return') {
          const field = doc.activeElement;
          if (field.tagName !== 'INPUT') return doc.execCommand('insertParagraph', false, '');
          const enter = new KeyboardEvent('keydown', {key:'Enter',code:'Enter',bubbles:true,cancelable:true});
          if (field.dispatchEvent(enter)) field.form?.requestSubmit();
          field.blur();
        }`,
        );
    }
    if (id.endsWith('/src/demo/main.jsx')) {
      return code.replace('screenSize ? <App /> : <DemoShell>', '<DemoShell>');
    }
    if (id.endsWith('/src/hooks/app/useOverlayPages.js')) {
      const insert = 'return { insightsOpen, notesOpen, contactsOpen,';
      if (!code.includes(insert)) this.error('App overlay actions changed');
      return code.replace(
        insert,
        `
        const hasAccounts=useMailStore(s=>s.accounts.length>0);
        useEffect(()=>{
          if(!hasAccounts)return;
          const destination=new URLSearchParams(location.search).get('page');
          if(destination==='contacts')openContacts();
          if(destination==='notes')openNotes();
          if(destination==='insights')openInsights();
        },[hasAccounts,openContacts,openNotes,openInsights]);
        ` + insert,
      );
    }
  },
  configureServer(server) {
    server.middlewares.use('/mobile.html', (req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(frame());
    });
  },
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'mobile.html', source: frame() });
  },
};
