import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import { listSourceFiles } from '../../../scripts/lib/sourceFiles.mjs';

/**
 * drained.test.js reads JSX text and four props with a regex, so English handed
 * to anything else passed it: `x || '(No subject)'`, `label="First contact"`,
 * `setError('Move failed')`, `${n} email(s) failed`. This walks the syntax tree
 * instead and looks at every literal.
 */

// Whole files whose English is not interface text.
const NOT_UI = [
  /__tests__|\.test\.|^src\/(test|demo)\//,
  /^src\/features\/blitz\//, /focus\/scenes\//, // GPU renderer internals, shaders
  /mobile\/(featureParity|parity)\.js$/, /settingsManifest\.js$/, // test manifest, search words
  /emojiData\.js$/, /exportSampleData\.js$/, /data\/preview/, /tips\/(ArchiveVaultTip|safetyScenarios)\.jsx?$/, // sample mail
  /i18n\/languages\.js$/, /preview\/(gate|perf|deviceHooks)\.js$/, // names, measuring tools
  /ui\/mail\/translate(Selection)?\.js$/, // English text to catalog key
  /useComposePrefills\.js$/, /translationReport\.js$/, // reports the MailVault team reads
  /utils\/(googleFonts|signatureFonts)\.js$/, /adoptGraphFolderKeys\.js$/, // font stacks, folder names servers use
  /AiComposeActions\.jsx$/, /quickReplies\.js$/, /AiProvidersSettings\.jsx$/, // prompts to a model
];

// Text that is the same in every language, or that no person reads.
const ALLOWED = new Set([
  'Proton Mail Bridge', 'Google Fonts', 'Nerd Fonts', 'DirectX 12', // brands
  'made with ♥ by', // the watermark's lettering, part of the logo
  'From: sender@example.com', 'Subject: Your receipt for order 1041', // the prompt a rule sends, word for word
  'Mailbox: INBOX', 'Has attachments: true', 'Rule: {}',
  'MailVault', 'Nell Okafor', 'Priya Raines', 'Rowan Marsh', 'Prime Cut Studio', // the preview cast
  '/email@address/INBOX/cur/1234:2,S.eml', 'AI model', // a sample path, a daemon code
  'XOAUTH2 auth failed', 'No password', 'Login failed', 'Server unreachable', 'Failed to read mbox file', // error texts the code matches
  'Message UID {} is no longer in {}', 'Daily download limit reached', 'Insights request cancelled', // errors told apart by a flag or a class
  'Unknown daemon error', 'Graph {} {}/{}: not done', // logs
  '(No subject)', 'Sent', 'Date range', // a grouping key (subjectText), a server folder, a tab's key
  'MailVault - social.png', '{} preview', // a file name, a font family
]);

const DATE_FORMAT = /^M{3,4} d, yyyy$/;
const PROSE = /^[^A-Za-z<{]*[A-Z][\w'’]*,?(?:\s+\S+)*\s+\(?[a-z]{2,}/;
// The mail workspace names its strings by their English text (deskText).
const DESK = readFileSync('src/ui/mail/translate.js', 'utf8') + readFileSync('src/ui/mail/translateSelection.js', 'utf8');
const SUFFIX = /\{\}\)? \(?[a-z]{4,}/; // `${n} email(s) failed`
const WORD = /^[A-Z][a-z]+$/;
const TEXT_PROPS = /^(name|label|title|alt|description|placeholder|.*Label|aria-label)$/;
const SILENT_CALL = /^(console\.|new |t$|tr$|tErr$|translate$|translated$|text$|deskText$|log$|.*\.(includes|startsWith|endsWith|test|match|has|querySelector\w*)$)/;

function englishIn(file) {
  const src = readFileSync(file, 'utf8');
  const ast = parse(src, { sourceType: 'module', plugins: ['jsx', 'importMeta'] });
  const found = [];
  const flag = (node, value) => {
    const v = value.replace(/\s+/g, ' ').trim();
    if (!ALLOWED.has(v) && !DATE_FORMAT.test(v) && !DESK.includes(`${v}: '`) && !DESK.includes(`'${v}': '`)) found.push(`${file}:${node.loc.start.line} ${JSON.stringify(v)}`);
  };
  const code = (n) => src.slice(n.start, n.end);

  (function walk(node, parent, key) {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, parent, key));
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'ImportDeclaration': return;
      case 'NewExpression': if (/Error$/.test(code(node.callee))) return; break;
      case 'CallExpression': if (SILENT_CALL.test(code(node.callee))) return; break;
      case 'JSXAttribute': if (/^(className|style|d|sandbox|rel|data-.*)$/.test(code(node.name))) return; break;
      case 'JSXText':
        if (/[A-Za-z]{3,}/.test(node.value.replace(/&\w+;/g, '')) && !WORD.test(node.value.trim())) flag(node, node.value);
        return;
      case 'StringLiteral':
      case 'TemplateLiteral': {
        const v = node.type === 'StringLiteral' ? node.value : node.quasis.map((q) => q.value.cooked).join('{}');
        const compared = parent.type === 'BinaryExpression' && /^[!=]=/.test(parent.operator);
        const fallback = parent.type === 'LogicalExpression' && key === 'right' && file.endsWith('.jsx');
        const prop = parent.type === 'JSXAttribute' && TEXT_PROPS.test(code(parent.name));
        if (!compared && !/<|\/\*|var\(|:\S+;|: \{\}$|^fixed /.test(v)
          && (PROSE.test(v) || SUFFIX.test(v) || (WORD.test(v) && (fallback || prop)))) flag(node, v);
        break;
      }
    }
    for (const k of Object.keys(node)) {
      if (k !== 'loc' && k !== 'leadingComments' && k !== 'trailingComments' && typeof node[k] === 'object') walk(node[k], node, k);
    }
  })(ast.program, ast);
  return found;
}

describe('English in expressions', () => {
  it('leaves no fixed English for a person to read', () => {
    const files = listSourceFiles(['src'], ['.js', '.jsx']).filter((f) => !NOT_UI.some((re) => re.test(f)));
    expect(files.length).toBeGreaterThan(300);
    expect(files.flatMap(englishIn)).toEqual([]);
  });
});
