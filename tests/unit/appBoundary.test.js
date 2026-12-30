import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
const read = path => readFileSync(path, 'utf8');
const capability = name => JSON.parse(read(`src-tauri/capabilities/${name}.json`)).permissions;
const nameOf = p => (typeof p === 'string' ? p : p.identifier);

describe('what the app page may do with files', () => {
  it('holds only the file commands the page calls', () => {
    const fs = [...capability('default'), ...capability('compose')].map(nameOf).filter(p => p.startsWith('fs:'));
    expect([...new Set(fs)].sort()).toEqual(['fs:allow-exists', 'fs:allow-mkdir', 'fs:allow-read-dir', 'fs:allow-stat', 'fs:allow-write-text-file', 'fs:default']);
  });

  // The app data folder is allowed at start (allow_app_data_dir) and a saved log by its dialog.
  it('sees the user\'s folders only to ask whether a file is there and how large it is', () => {
    const scoped = capability('default').filter(p => p.identifier?.startsWith('fs:'));
    expect(scoped.map(nameOf).sort()).toEqual(['fs:allow-exists', 'fs:allow-stat']);
  });
});

describe('Android keeps mail out of backups', () => {
  const main = 'src-tauri-mobile/gen/android/app/src/main';
  it('neither the cloud nor a move to a new phone copies the app data', () => {
    const app = read(`${main}/AndroidManifest.xml`).match(/<application[^>]*>/)[0];
    expect(app).toContain('android:allowBackup="false"');
    expect(app).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    const rules = read(`${main}/res/xml/data_extraction_rules.xml`);
    for (const part of ['cloud-backup', 'device-transfer']) {
      const body = rules.match(new RegExp(`<${part}[^>]*>([\\s\\S]*?)</${part}>`))[1];
      for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) expect(body).toContain(`<exclude domain="${domain}" path="." />`);
    }
  });
});

describe('workflow tokens', () => {
  it('every workflow says what its token may do', () => {
    for (const file of readdirSync('.github/workflows')) {
      const text = read(`.github/workflows/${file}`);
      if (/^permissions:/m.test(text)) continue;
      const jobs = text.slice(text.search(/^jobs:/m)).split(/^ {2}(?=[\w-]+:\s*$)/m).slice(1);
      for (const job of jobs) expect(job, `${file} ${job.split(':')[0]}`).toMatch(/^ {4}permissions:/m);
    }
  });
});

describe('GitHub Actions', () => {
  // A tag can be moved to other code; a commit id cannot. dependabot.yml proposes the newer ones.
  it('are pinned to a commit, with the version beside it', () => {
    for (const file of readdirSync('.github/workflows')) {
      for (const [line, ref] of read(`.github/workflows/${file}`).matchAll(/^[ #]*(?:- )?uses: +(?!\.\/)(.*)$/gm)) {
        expect(ref, `${file}: ${line.trim()}`).toMatch(/^[\w./-]+@[0-9a-f]{40} # \S+$/);
      }
    }
    expect(read('.github/dependabot.yml')).toMatch(/package-ecosystem: github-actions/);
  });
});

describe('the website API', () => {
  it('serves files only where it lies beside the site, not on the server, where its parent holds its database', () => {
    const src = read('website/api/server.js');
    const at = src.indexOf('express.static(');
    expect(src.slice(at - 200, at)).toContain("if (fs.existsSync(path.join(__dirname, '..', 'index.html')))");
    expect(existsSync('website/index.html')).toBe(true);
  });
});
