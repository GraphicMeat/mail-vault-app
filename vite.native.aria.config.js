import { resolve,dirname } from 'node:path';
import base from './vite.config.js';
import { ariaWorkspace } from './scripts/aria-workspace.mjs';

// Both native previews boot the real workspace without the browser demo's
// global shims, account fixtures, storage or comparison shell.
export default ({mode}) => {
  if(!['desktop','mobile'].includes(mode)) throw new Error('Choose desktop or mobile');
  const mobile = mode === 'mobile';
  const ports = new Map([
    ['stores/safeStorage','storage'],['services/transport','transport'],
    ['services/daemonClient','transport'],['hooks/app/useStartupLoad','startup'],
    ['hooks/usePipelineCoordinator','startup'],['hooks/useEmailScheduler','startup'],
    ['hooks/useSearchIndexConfig','startup'],
  ].map(([source,target])=>[resolve('src',source),resolve('src/preview',target+'.js')]));
  return {
    ...base,
    resolve:{alias:{'@review/elements':resolve('src/ui/aria/elements.jsx')}},
    define:{'import.meta.env.ARIA_PHONE':JSON.stringify(mobile)},
    plugins:[
      ...ariaWorkspace(),...base.plugins.slice(1),
      {
        name:'native-ports',enforce:'pre',
        resolveId(source,importer){
          if(!mobile||!importer||!source.startsWith('.'))return;
          return ports.get(resolve(dirname(importer),source.replace(/\.js$/,'')));
        },
        transformIndexHtml:{order:'pre',handler(html){
          return mobile?html.replace('/src/main.jsx','/src/preview/phone.js')
            .replace('data-shell="desktop"','data-shell="mobile"')
            .replace('initial-scale=1.0','initial-scale=1.0, viewport-fit=cover'):html;
        }}
      }
    ],
    build:{...base.build,outDir:resolve('target/aria-preview',mode)}
  };
};
