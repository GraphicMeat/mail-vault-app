import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync, writeFileSync, rmSync, mkdtempSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { JSDOM } from 'jsdom';
import { LOCALES, render, keyOf } from '../../website/i18n/i18n.mjs';
import { cacheControlForPath, retainedDemoAssets, shouldRetainDemoAsset } from '../../scripts/website-release.mjs';

const root = resolve('website');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

function englishPages(dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = resolve(dir, entry.name);
    if (entry.isDirectory() && !['api', 'assets', 'demo', 'i18n', 'node_modules', 'screenshots', 'b'].includes(entry.name)) {
      return englishPages(file);
    }
    if (entry.isFile() && entry.name.endsWith('.html') && /<html[^>]*lang="en"/.test(readFileSync(file, 'utf8'))) {
      return [file];
    }
    return [];
  });
}

describe('homepage demo launcher', () => {
  // The English hero shows the hero clip; the launcher lies over it and opens the
  // live demo in a separate window. The locale homepages keep the demo image.
  it('uses a separate-window live demo launcher over the hero clip with no app preload', () => {
    const html = read('index.html');
    const dom = new JSDOM(html);
    const image = dom.window.document.querySelector('.hm-hero-clip .mv-clip-media > a.hm-hero-demo');
    expect(image?.tagName).toBe('A');
    expect(image?.getAttribute('href')).toBe('/demo/?lang=en');
    expect(image?.getAttribute('target')).toBe('_blank');
    expect(image?.getAttribute('rel')).toContain('noopener');
    expect(image?.getAttribute('aria-label')).toBe('Open the demo in a new window');
    expect(image?.querySelectorAll('a')).toHaveLength(0);
    // The launch button says what the clip opens; no corner badge repeats it.
    expect(image?.querySelector('.mv-demo-badge')).toBeNull();
    expect(image?.querySelector('.mv-demo-launch')?.textContent).toContain('Open the demo');
    expect(image?.parentElement.querySelector('video')?.getAttribute('aria-label')).toMatch(/inbox/i);
    // The hero has one button and one way into the demo: no demo text link beside "Other platforms".
    expect(dom.window.document.querySelector('.hm-hero .mv-actions [data-acquisition-destination="demo"]')).toBeNull();
    expect(dom.window.document.querySelector('.hm-hero-links > a[data-acquisition-destination="demo"]')).toBeNull();
    expect(dom.window.document.querySelectorAll('.hm-hero [data-acquisition-destination="demo"]')).toHaveLength(1);
    expect(dom.window.document.querySelectorAll('.hm-hero .mv-actions [data-acquisition-destination="thank_you"]')).toHaveLength(3);
    expect(dom.window.document.querySelectorAll('.hm-hero-links > a[data-acquisition-destination="setup"]')).toHaveLength(1);
    expect(html).not.toContain('See how it works');
    expect(dom.window.document.querySelector('.hm-hero-clip figcaption')?.textContent.trim()).toBe('A real inbox with 300 sample emails. No signup.');
    expect(dom.window.document.querySelector('.hm-hero-clip figcaption a')).toBeNull();
    expect(html).not.toMatch(/<iframe[^>]+demo|<(?:link|script)[^>]+(?:prefetch|preload|modulepreload)[^>]+demo|<script[^>]+\/demo\/assets\//i);
  });
});

describe('demo navigation and locale handoff', () => {
  it('makes every English demo link a named separate-window handoff', () => {
    const links = englishPages().flatMap((file) => Array.from(new JSDOM(readFileSync(file, 'utf8')).window.document.querySelectorAll('a[href^="/demo/"]')));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href')).toBe('/demo/?lang=en');
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toContain('noopener');
      expect(link.getAttribute('aria-label')).toMatch(/new window/i);
    }
  });

  it.each(LOCALES)('renders the app locale code for $dir', (locale) => {
    const source = '<a href="/demo/?lang=en" target="_blank" rel="noopener" aria-label="Open the MailVault demo in a new window">Try the demo</a>';
    const output = render(source, 'index.html', locale, {});
    expect(output).toContain(`/demo/?lang=${locale.app}`);
  });

  it.each(LOCALES)('localizes captured preview assets for $dir', (locale) => {
    const source = '<img src="/demo/assets/demo-preview-en-light-wide-abc123456789.webp" srcset="/demo/assets/demo-preview-en-light-compact-abc123456789.webp 720w">';
    const output = render(source, 'index.html', locale, {});
    const manifest = JSON.parse(readFileSync(resolve(root, 'demo-preview-manifest.json'), 'utf8'));
    expect(output).toContain(`/demo/assets/${manifest[`${locale.dir}-light-wide`]}`);
    expect(output).toContain(`/demo/assets/${manifest[`${locale.dir}-light-compact`]}`);
  });

  it.each(LOCALES)('ships the localized homepage handoff for $dir', (locale) => {
    const html = read(`${locale.dir}/index.html`);
    const link = new JSDOM(html).window.document.querySelector('.hm-hero a[data-acquisition-destination="demo"]');
    expect(link?.getAttribute('href')).toBe(`/demo/?lang=${locale.app}`);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('aria-label')).not.toBe('Open the demo in a new window');
    expect(link?.querySelector('.mv-demo-launch')).not.toBeNull();
  });
});

describe('static cache policy', () => {
  it('caches hashed demo assets for seven days and validates HTML', () => {
    expect(cacheControlForPath('/demo/assets/index-abc123.js')).toBe('public, max-age=604800, immutable');
    expect(cacheControlForPath('/demo/assets/index-abc123.js?v=1')).toBe('public, max-age=604800, immutable');
    expect(cacheControlForPath('/demo/assets/index-abc123.css')).toBe('public, max-age=604800, immutable');
    expect(cacheControlForPath('/demo/index.html')).toBe('no-cache');
    expect(cacheControlForPath('/demo/')).toBe('no-cache');
    expect(cacheControlForPath('/index.html')).toBe('no-cache');
  });

  it('retains hashed demo assets through the eight-day grace window', () => {
    const now = Date.parse('2026-09-12T00:00:00Z');
    expect(shouldRetainDemoAsset('/var/www/mailvaultapp/demo/assets/index-abc123.js', now - 8 * 86400000, now)).toBe(true);
    expect(shouldRetainDemoAsset('/var/www/mailvaultapp/demo/assets/index-abc123.js', now - 8 * 86400000 - 1, now)).toBe(false);
    expect(shouldRetainDemoAsset('/var/www/mailvaultapp/demo/index.html', now - 99 * 86400000, now)).toBe(false);
  });

  it('retains active old chunks and ages retired chunks from retirement', () => {
    const now = Date.parse('2026-09-12T00:00:00Z');
    const active = '/demo/assets/shared-old-abc123.js';
    const retired = '/demo/assets/retired-old-def456.js';
    const expired = '/demo/assets/expired-old-ghi789.js';
    const keep = retainedDemoAssets({
      current: [active],
      previous: [active, retired, expired],
      retiredAt: { [retired]: now - 7 * 86400000, [expired]: now - 9 * 86400000 },
      nowMs: now,
    });
    expect(keep).toEqual(new Set([active, retired]));
  });

  it('keeps deployment retention and cache policy coupled to the workflow', () => {
    // The Caddy half of the deploy runs as root from deploy/mailvault-standup.sh.
    const workflow = readFileSync('.github/workflows/deploy-website.yml', 'utf8')
      + readFileSync('deploy/mailvault-standup.sh', 'utf8');
    expect(workflow).toContain("--exclude='demo/assets/'");
    expect(workflow).toContain('Cache-Control \\\"public, max-age=604800, immutable\\\"');
    expect(workflow).toContain('Cache-Control \\\"no-cache\\\"');
    expect(workflow).toContain('mmin +11520');
    expect(workflow).toContain('grep -Fxq "$name" "$MANIFEST"');
  });
});

// The patch runs on the Linux deploy host. Git for Windows keeps awk off the
// PATH a plain shell gets, so the box that runs this suite may not have it.
const hasAwk = (() => { try { execFileSync('awk', ['BEGIN{}']); return true; } catch { return false; } })();

describe.skipIf(!hasAwk)('Caddy 404 patch', () => {
  // The step is root-only, so it lives in the root-installed standup script.
  const workflow = readFileSync('.github/workflows/deploy-website.yml', 'utf8');
  const standup = readFileSync('deploy/mailvault-standup.sh', 'utf8');
  const stepMatch = standup.match(/# --- step: Ensure Caddy returns 404 for missing pages[\s\S]*?\n# --- end step\n/);
  const stepText = stepMatch ? stepMatch[0] : '';
  const snipMatch = stepText.match(/^\s*SNIP=(\S+)$/m);
  const snip = snipMatch ? snipMatch[1] : null;
  const awkMatch = stepText.match(/awk '([\s\S]*?)' "\$CF"/);
  const program = awkMatch ? awkMatch[1] : null;
  const printMatch = stepText.match(/print "(\s*import \S+)"/);
  const printedImportLine = printMatch ? printMatch[1].trim() : null;
  const fixture = resolve('tests/fixtures/caddy/mailvaultapp.caddyfile');
  const oldTryFiles = 'try_files {path} {path}.html {path}/ /index.html';
  const newTryFiles = 'try_files {path} {path}.html {path}/';

  function withTmpDir(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'mv-caddy-'));
    try {
      return fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('adds the step with an absolute-path snippet and an awk program', () => {
    expect(stepText).not.toBe('');
    expect(program).toBeTruthy();
    expect(snip).toBe('/etc/caddy/mailvault-404.caddy');
  });

  it('imports the snippet by absolute path, both in the awk insert and the idempotence guard', () => {
    // Regression for a live-deploy failure: Caddy resolves a relative `import`
    // against the importing file's directory, and the step validates a copy
    // living elsewhere, so a relative import broke `caddy validate` on every run.
    expect(printedImportLine).toBe(`import ${snip}`);
    expect(stepText).toContain('grep -qF "import $SNIP" "$CF"');
  });

  it('validates and installs next to the real Caddyfile, not in /tmp', () => {
    expect(stepText).toContain('caddy validate --config "$CF.new" --adapter caddyfile');
    expect(stepText).not.toContain('/tmp/Caddyfile.new');
  });

  it('writes the snippet heredoc before checking the early-exit guard, so a snippet-only change is not skipped', () => {
    const catIdx = stepText.indexOf('cat > "$NEW"');
    const guardIdx = stepText.indexOf('grep -qF "import $SNIP" "$CF" && cmp -s "$NEW" "$SNIP"');
    expect(catIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(-1);
    expect(catIdx).toBeLessThan(guardIdx);
  });

  it('repeats the site security headers on 404s, since the error route skips the site header block', () => {
    const snippet = (stepText.match(/<<'CADDY'\n([\s\S]*?)\n\s*CADDY\n/) || [])[1] || '';
    const siteHeaders = readFileSync(fixture, 'utf8').match(/\n {4}header \{\n([\s\S]*?)\n {4}\}/)[1]
      .split('\n').map((l) => l.trim()).filter(Boolean);
    expect(siteHeaders.length).toBeGreaterThan(0);
    for (const h of siteHeaders) expect(snippet, h).toContain(h);
  });

  it('rewrites try_files and inserts the absolute import before handle /api/*, leaving everything else untouched', () => {
    const before = readFileSync(fixture, 'utf8');
    const out = execFileSync('awk', [program, fixture], { encoding: 'utf8' });

    expect(out).not.toContain(oldTryFiles);
    expect(out.match(new RegExp(newTryFiles.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(1);
    expect(out.match(/import \/etc\/caddy\/mailvault-404\.caddy/g)).toHaveLength(1);
    expect(out.indexOf('import /etc/caddy/mailvault-404.caddy')).toBeLessThan(out.indexOf('handle /api/* {'));

    const beforeLines = before.split('\n');
    const outWithoutImport = out.split('\n').filter((l) => l.trim() !== 'import /etc/caddy/mailvault-404.caddy');
    expect(outWithoutImport).toHaveLength(beforeLines.length);
    outWithoutImport.forEach((line, i) => {
      if (beforeLines[i].includes(oldTryFiles)) {
        expect(line.trim()).toBe(newTryFiles);
      } else {
        expect(line).toBe(beforeLines[i]);
      }
    });
  });

  it('fails loudly instead of installing a half-patched file when an anchor is missing', () => {
    const base = readFileSync(fixture, 'utf8');
    withTmpDir((dir) => {
      const tmpNoTryFiles = join(dir, 'no-tryfiles.caddyfile');
      const tmpNoApi = join(dir, 'no-api.caddyfile');
      writeFileSync(tmpNoTryFiles, base.split('\n').filter((l) => !l.includes(oldTryFiles)).join('\n'));
      writeFileSync(tmpNoApi, base.split('\n').filter((l) => !l.includes('handle /api/* {')).join('\n'));
      expect(() => execFileSync('awk', [program, tmpNoTryFiles], { encoding: 'utf8' })).toThrow();
      expect(() => execFileSync('awk', [program, tmpNoApi], { encoding: 'utf8' })).toThrow();
    });
  });

  it('replaces only the exact live try_files line, leaving a similar decoy line from another site block untouched', () => {
    const decoyBlock = 'other.example.com {\n    handle {\n        try_files {path} {path}.html {path}/index.html\n    }\n}\n';
    const base = readFileSync(fixture, 'utf8');
    withTmpDir((dir) => {
      const tmpPath = join(dir, 'with-decoy.caddyfile');
      writeFileSync(tmpPath, decoyBlock + base);
      const out = execFileSync('awk', [program, tmpPath], { encoding: 'utf8' });
      const outLines = out.split('\n');
      expect(outLines.filter((l) => l.trim() === 'try_files {path} {path}.html {path}/index.html')).toHaveLength(1);
      expect(outLines.filter((l) => l.trim() === newTryFiles)).toHaveLength(1);
    });
  });

  it('covers exactly the locales exported by i18n.mjs, in order, so a new locale cannot silently get the English 404', () => {
    const alt = stepText.match(/\^\/\(([a-z-]+(?:\|[a-z-]+)*)\)\//);
    expect(alt).toBeTruthy();
    expect(alt[1].split('|')).toEqual(LOCALES.map((l) => l.dir));
  });

  it('every 404 page the snippet can rewrite to actually exists', () => {
    expect(existsSync(resolve(root, '404.html'))).toBe(true);
    for (const { dir } of LOCALES) {
      expect(existsSync(resolve(root, dir, '404.html'))).toBe(true);
    }
  });

  it('restores the Caddyfile from its backup if the patch fails partway through', () => {
    // Regression: on a first-install reload failure, the old trap deleted the
    // snippet but left $CF importing it, breaking every site on the box.
    expect(stepText).toContain('cp "$CF.bak-$STAMP" "$CF"');
    const trapMatch = stepText.match(/trap '([^']*)' ERR/);
    expect(trapMatch).toBeTruthy();
    expect(trapMatch[1].indexOf('cp "$CF.bak-$STAMP" "$CF"')).toBe(0);
  });

  it('checks a missing page for 404 in the post-deploy Cloudflare verify', () => {
    const verifyMatch = workflow.match(/- name: Verify via Cloudflare \(public\)[\s\S]*?(?=\n {6}- name:)/);
    expect(verifyMatch).toBeTruthy();
    expect(verifyMatch[0]).toContain("= 404");
    expect(verifyMatch[0]).toMatch(/-w '%\{http_code\}'.*= 404/s);
  });
});

it('keeps the homepage demo handoff source strings in the corpus', () => {
  const corpus = JSON.parse(readFileSync(resolve(root, 'i18n/corpus.json'), 'utf8'));
  const strings = Object.values(corpus).flatMap((chunk) => Object.entries(chunk));
  for (const text of ['Open the demo', 'Open the demo in a new window', 'Try the live demo in a new window', 'Try the live demo ↗', 'A real inbox with 300 sample emails. No signup.']) {
    expect(strings).toContainEqual([keyOf(text), text]);
  }
});

// 2027-01-01: the deploy used to log in as root with a key kept in GitHub, so one
// leaked secret or poisoned action owned the whole box.
describe('deploy privileges', () => {
  const workflow = readFileSync('.github/workflows/deploy-website.yml', 'utf8');
  const standup = readFileSync('deploy/mailvault-standup.sh', 'utf8');

  it('logs in as deploy-mv, never as a user taken from a secret', () => {
    expect(workflow).not.toContain('secrets.DEPLOY_USER');
    const targets = workflow.match(/\S+@\$\{\{ secrets\.DEPLOY_HOST \}\}/g) || [];
    expect(targets.length).toBeGreaterThan(5);
    for (const t of targets) expect(t).toBe('deploy-mv@${{ secrets.DEPLOY_HOST }}');
  });

  it('asks for root only through the standup script and its fixed subcommands', () => {
    // apt-get is sudo on the GitHub runner itself, not on the box.
    const sudo = workflow.split('\n').filter((l) => /\bsudo\b/.test(l) && !l.trim().startsWith('#') && !l.includes('apt-get'));
    expect(sudo.length).toBeGreaterThan(0);
    for (const l of sudo) expect(l).toMatch(/sudo -n \/usr\/local\/sbin\/mailvault-standup( (prepare|deploy))?'/);
    const used = [...workflow.matchAll(/\$STANDUP (\S+?)"/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(['probe-get', 'probe-poison', 'probe-clear']));
    for (const sub of ['prepare', 'deploy', ...used]) expect(standup).toMatch(new RegExp(`^\\s+${sub}\\)`, 'm'));
  });

  it('never sources or executes what the deploy user staged', () => {
    expect(standup).not.toMatch(/^\s*(source|\.)\s+"?\$SRC/m);
    expect(standup).not.toMatch(/bash\s+"?\$SRC/);
    expect(standup).toContain('--no-links');
    // deploy-mv owns the staging tree and can swap any name in it for a symlink,
    // so root must only ever read it with deploy-mv's own rights.
    const staged = standup.split('\n').filter((l) => l.includes('"$SRC/')
      && !/^\s*(#|local |\|\| \{)/.test(l));
    expect(staged.length).toBeGreaterThan(1);
    for (const l of staged) expect(l, l).toContain('as_deploy ');
    expect(standup).not.toContain('/tmp/Caddyfile.new');
  });
});

// The probe mints a real Stripe customer, and Stripe's "New customers" figure keeps
// counting it after the delete. Runs the step's own script against stubbed ssh and curl.
const hasProbeTools = (() => {
  if (process.platform === 'win32') return false;
  try { execFileSync('bash', ['-c', 'command -v jq && command -v git']); return true; } catch { return false; }
})();

describe.skipIf(!hasProbeTools)('checkout heal probe gate', () => {
  const workflow = readFileSync('.github/workflows/deploy-website.yml', 'utf8');
  const step = workflow.match(/- name: Verify checkout self-heals a poisoned customer row\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/);
  const script = step ? step[1].replace(/^ {10}/gm, '').replace(/\$\{\{[^}]*\}\}/g, 'stub') : '';

  const SSH = `#!/bin/bash
cmd="\${!#}"
case "$cmd" in
  *mailvault-standup\\ probe-get) if [ -f "$STUB/minted" ]; then echo cus_healed; fi ;;
  *mailvault-standup\\ probe-*) : ;;
  *) bash -c "\${cmd//\\/var\\/lib\\/mailvault-deploy/$STUB}" ;;
esac
`;
  const CURL = `#!/bin/bash
case "$*" in
  *checkout-session*)
    echo minted >> "$STUB/mints"
    if [ -n "$STUB_BROKEN" ]; then echo '{"error":"checkout_failed"}'; exit 0; fi
    touch "$STUB/minted"
    echo '{"url":"https://checkout.stripe.com/c/x"}' ;;
  *DELETE*) rm -f "$STUB/minted" ;;
esac
`;

  let dir;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: join(dir, 'repo') });
  const change = (file, text) => {
    writeFileSync(join(dir, 'repo', file), text);
    git('add', '.');
    git('commit', '-qm', 'change');
  };
  const deploy = (env = {}) => {
    try {
      execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        cwd: join(dir, 'repo'),
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, STUB: dir, STRIPE_SECRET_KEY: 'sk_a', ...env },
        stdio: 'pipe',
      });
      return true;
    } catch { return false; }
  };
  const mints = () => (existsSync(join(dir, 'mints')) ? readFileSync(join(dir, 'mints'), 'utf8').trim().split('\n').length : 0);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mv-heal-'));
    for (const d of ['bin', 'repo/website/api', 'repo/.github/workflows']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'bin/ssh'), SSH, { mode: 0o755 });
    writeFileSync(join(dir, 'bin/curl'), CURL, { mode: 0o755 });
    git('init', '-q');
    writeFileSync(join(dir, 'repo/website/api/server.js'), 'one');
    change('.github/workflows/deploy-website.yml', 'one');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('mints a customer once, then not for a page-only deploy', () => {
    expect(deploy()).toBe(true);
    expect(mints()).toBe(1);
    change('website/index.html', 'new copy');
    expect(deploy()).toBe(true);
    expect(mints()).toBe(1);
  });

  it.each([
    ['billing code', () => change('website/api/server.js', 'two'), {}],
    ['the deploy workflow', () => change('.github/workflows/deploy-website.yml', 'two'), {}],
    ['the Stripe key', () => {}, { STRIPE_SECRET_KEY: 'sk_b' }],
  ])('probes again when %s changes', (_name, edit, env) => {
    expect(deploy()).toBe(true);
    edit();
    expect(deploy(env)).toBe(true);
    expect(mints()).toBe(2);
  });

  it('keeps probing until a failed probe passes', () => {
    expect(deploy({ STUB_BROKEN: '1' })).toBe(false);
    expect(deploy()).toBe(true);
    expect(mints()).toBe(2);
    expect(deploy()).toBe(true);
    expect(mints()).toBe(2);
  });

  it('never prints or stores the Stripe key', () => {
    expect(script).not.toMatch(/echo[^\n]*STRIPE_SECRET_KEY/);
    expect(deploy()).toBe(true);
    const marker = readFileSync(join(dir, 'heal-probe.sha256'), 'utf8').trim();
    expect(marker).toMatch(/^[0-9a-f]{64}$/);
  });
});
