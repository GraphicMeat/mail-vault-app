// Does everything a person can do to a mail, with a real pointer and keyboard in the whole program, against a real daemon
// and MailVault's mock servers, and reads on the servers what came of it: exactly what was wanted and nothing else.
//   node tools/actions.mjs --app ~/mail-vault-app [--daemon ..] [--mock ..] [--program ./mailvault] [--out ..] [--display :97] [--only scene]
// The daemon and the mock: `cargo build -p mailvault-daemon -p mock-imap-server` in mail-vault-app, a debug build, because
// only that one takes plain connections to this machine. `npm ci` there for imapflow. Linux, with Xvfb, xdotool, ImageMagick.
import { world, differs, sleep } from './world.mjs';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

const given = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(x => { const [k, ...v] = x.trim().split(' '); return [k, v.join(' ') || true]; }));
const app = given.app ?? `${homedir()}/mail-vault-app`;
const o = { app, daemon: given.daemon ?? `${app}/target/debug/mailvault-daemon`, mock: given.mock ?? `${app}/target/debug/mock-imap-server`, program: given.program ?? './mailvault', out: given.out ?? '/tmp/actions', display: given.display ?? ':97' };
for (const f of [o.daemon, o.mock, o.program]) if (!existsSync(f)) { console.error(`${f} is not there`); process.exit(2); }

const results = [];
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await w?.stop(); process.exit(1); });
let w, was, list;
const box = s => s.split(' ')[0].toLowerCase();
const where = s => Object.entries(was).find(([k, rows]) => !k.includes('vault') && rows.some(r => r.startsWith(s)));
const row = s => where(s)[1].find(r => r.startsWith(s));
/** The mail with these flags more and those fewer. */
const flags = (s, add = [], drop = []) => { const r = row(s), at = where(s)[0], f = r.slice(s.length).trim().split(' ').filter(x => x && !drop.includes(x)); const now = [s, ...[...new Set([...f, ...add])].sort()].join(' '); return [`- ${at}: ${r}`, `+ ${at}: ${now}`]; };
const moved = (s, to) => [`- ${where(s)[0]}: ${row(s)}`, `+ ${box(s)}/${to}: ${row(s)}`];
const kept = (s, sign = '+') => [`${sign} ${box(s)}/vault/INBOX: ${s}`];
const back = want => want.map(x => (x[0] === '+' ? '-' : '+') + x.slice(1));
const SEEN = ['\\Seen'], STAR = ['\\Flagged'];

/** Does it, waits until the servers hold what is wanted, and a little longer for what is not. Each of `or` is right as well. */
async function step(name, how, act, want = [], ...or) {
  const wanted = JSON.stringify([...want].sort());
  let got;
  try {
    await act();
    for (let i = 0; i < 25; i++) { got = differs(was, await w.holds()); if (JSON.stringify(got) === wanted && (want.length || i > 6)) break; await sleep(400); }
    await sleep(900);
    const now = await w.holds();
    got = differs(was, now);
    was = now;
  } catch (e) { got = [String(e.stack)]; }
  const ok = [want, ...or].some(one => JSON.stringify(got) === JSON.stringify([...one].sort()));
  results.push({ scene: w.scene, name, how, ok });
  console.log(`${ok ? 'ok   ' : 'FAULT'} ${w.scene}: ${name} (${how})${or.length && !got.length ? ': not done' : ''}`);
  if (!ok) { console.log(`      wanted ${wanted}\n      got    ${JSON.stringify(got)}`); w.shot(`fault-${results.length}`); }
}
async function scene(name, settings, play) {
  if (given.only && given.only !== name) return;
  w = await world(o);
  w.scene = name;
  try {
    w.boot();
    await sleep(2500);
    w.tag = (await w.rpc('tags.ensure', { name: 'Bills', color: '#3366cc' })).id;
    w.choose(settings(w.tag));
    w.show();
    await sleep(9000);
    was = await w.holds();
    list = [];
    for (const who of ['Ann', 'Ben']) for (let i = 1; i < 15; i++) list.push(`${who} letter ${String(i).padStart(2, '0')}`);
    await play();
  } finally { await w.stop(); }
}

// ---- Where things are in a window of 1440 by 900 ----
const line = s => 104 * list.indexOf(s);
const gone = s => { list = list.filter(x => x !== s); };
const WEDGES = ['archive', 'read', 'star', 'reply', 'replyAll', 'forward', 'new', 'move', 'spam', 'delete', 'export', 'snooze', 'go'];
const wheel = async (s, what) => {
  const x = 450, y = 190 + line(s), a = (WEDGES.indexOf(what) + 0.5) * 2 * Math.PI / WEDGES.length;
  await w.click(x, y, 3); await sleep(500);
  await w.click(Math.round(x + 112 * Math.sin(a)), Math.round(y - 112 * Math.cos(a))); await sleep(400);
};
const yes = () => w.click(822, 510), no = () => w.click(617, 510);
const open = async s => { await w.click(450, 190 + line(s)); await sleep(900); };
const TOOLS = { reply: 727, forward: 806, archive: 894, delete: 982, move: 1046, unread: 1137, star: 1223 };
const tool = async what => { await w.click(TOOLS[what], 200); await sleep(500); };
/** From nothing: the first `n` ticked with the keyboard. */
const tick = async n => { await w.key('Escape', 'Escape', 'Escape'); for (let i = 0; i < n; i++) await w.key('j', 'x'); await sleep(500); };
const BAR = { read: 608, unread: 752, archive: 876 };
const bar = what => w.click(BAR[what], 851);
const more = async what => { await w.click(937, 851); await sleep(600); await w.click(1000, { move: 612, snooze: 686, delete: 768, everywhere: 806 }[what]); await sleep(700); };
const undo = () => w.key('ctrl+z');

await scene('wheel', () => ({}), async () => {
  const [a, b, c, d, e, f] = list;
  await step('open', 'a click, then three seconds', async () => { await open(a); await sleep(3200); }, flags(a, SEEN));
  await w.key('Escape');
  await step('read', 'wheel', () => wheel(b, 'read'), flags(b, SEEN));
  await step('unread', 'wheel', () => wheel(b, 'read'), flags(b, [], SEEN));
  await step('star', 'wheel', () => wheel(b, 'star'), flags(b, STAR));
  await step('undo a star', 'Ctrl+Z', undo, flags(b, [], STAR));
  await step('delete, answered no', 'wheel, Cancel', async () => { await wheel(c, 'delete'); await no(); });
  const del = moved(c, 'Trash');
  await step('delete', 'wheel, then yes', async () => { await wheel(c, 'delete'); await yes(); }, del);
  await step('undo a delete', 'Ctrl+Z', undo, back(del));
  const spam = moved(d, 'Junk');
  await step('spam', 'wheel', () => wheel(d, 'spam'), spam);
  await step('undo spam', 'Ctrl+Z', undo, back(spam));
  const move = moved(e, 'Projects');
  await step('move', 'wheel, then the list', async () => { await wheel(e, 'move'); await w.click(372, 808); }, move);
  await step('undo a move', 'Ctrl+Z', undo, back(move));
  const nap = moved(e, 'Snoozed');
  await step('snooze', 'wheel, Tomorrow', async () => { await wheel(e, 'snooze'); await w.click(487, 667); }, nap);
  await step('undo a snooze', 'Ctrl+Z', undo, back(nap));
  await step('archive', 'wheel', () => wheel(f, 'archive'), kept(f));
  await step('closed by Escape', 'wheel', async () => { await w.click(450, 190, 3); await sleep(500); await w.key('Escape', 'Escape'); });
});

await scene('keyboard', () => ({}), async () => {
  const [a, b, c, d] = list;
  const at = async n => { await w.key('Escape', 'Escape', 'Home'); for (let i = 0; i <= n; i++) await w.key('j'); await sleep(400); };
  await step('star', 's', async () => { await at(0); await w.key('s'); await w.key('Escape'); }, flags(a, STAR));
  await step('archive', 'e', async () => { await at(1); await w.key('e'); await w.key('Escape'); }, kept(b));
  await step('move', 'm, then the list', async () => { await at(0); await w.key('m'); await sleep(600); await w.click(512, 382); }, moved(a, 'Projects'));
  gone(a);
  await step('snooze', 'b, Tomorrow', async () => { await at(1); await w.key('b'); await sleep(600); await w.click(640, 240); }, moved(c, 'Snoozed'));
  gone(c);
  await step('delete', '#, then yes', async () => { await at(1); await w.key('numbersign'); await sleep(600); await yes(); }, moved(d, 'Trash'));
  gone(d);
  const all = list.flatMap(s => flags(s, SEEN));
  await step('all read', 'Ctrl+A, the bar', async () => { await w.key('Escape', 'Escape', 'ctrl+a'); await sleep(600); await bar('read'); }, all);
  await step('all unread again', 'Ctrl+Z', undo, back(all));
});

await scene('reader', () => ({}), async () => {
  const [a, b, c, d] = list;
  await step('star', 'toolbar', async () => { await open(a); await tool('star'); await w.key('Escape'); }, flags(a, STAR));
  await step('unread', 'toolbar', async () => { await open(b); await sleep(3500); await tool('unread'); await sleep(4000); await w.key('Escape'); });
  await step('archive', 'toolbar', async () => { await open(b); await tool('archive'); await w.key('Escape'); }, kept(b));
  await step('remove from the vault, answered yes', 'toolbar', async () => { await open(b); await w.click(905, 200); await sleep(600); await yes(); await w.key('Escape'); }, kept(b, '-'));
  await step('move', 'toolbar, then the list', async () => { await open(c); await tool('move'); await w.click(978, 390); }, moved(c, 'Projects'));
  gone(c);
  await step('delete', 'toolbar, then yes', async () => { await open(d); await tool('delete'); await yes(); }, moved(d, 'Trash'));
});

await scene('selection', () => ({ markAsReadMode: 'manual' }), async () => {
  const three = list.slice(0, 3);
  const read = three.flatMap(s => flags(s, SEEN));
  await step('three read', 'bar', async () => { await tick(3); await bar('read'); }, read);
  await step('three unread', 'bar', () => bar('unread'), back(read));
  await step('three archived', 'bar', () => bar('archive'), three.flatMap(s => kept(s)));
  const move = three.flatMap(s => [...moved(s, 'Projects'), ...kept(s, '-'), `+ ann/vault/Projects: ${s}`]);
  await step('three moved', 'bar, its menu, the list', async () => { await more('move'); await w.click(858, 808); }, move);
  await step('undo', 'Ctrl+Z', undo, back(move));
  const del = three.flatMap(s => moved(s, 'Trash'));
  await step('three deleted', 'bar, its menu, then yes', async () => { await tick(3); await more('delete'); await yes(); }, del);
  await step('undo', 'Ctrl+Z', undo, back(del));
  await step('one deleted everywhere', 'bar, its menu, then yes', async () => { await tick(1); await more('everywhere'); w.shot('everywhere'); await yes(); await sleep(3000); }, [`- ann/INBOX: ${list[0]}`, ...kept(list[0], '-')]);
  gone(list[0]);
  const two = [list[12], list[13]];
  await step('two of two accounts deleted', 'bar, its menu, then yes', async () => { await w.key('Escape', 'Escape', 'Home'); for (let i = 0; i < 13; i++) await w.key('j'); await w.key('x', 'j', 'x'); await sleep(600); await more('delete'); await yes(); }, two.flatMap(s => moved(s, 'Trash')));
});

await scene('row', tag => ({ quickActions: { defaults: { row: { mode: 'inline', entries: [...['star', 'toggleRead', 'archive', 'deleteServer'].map(action => ({ action })), { action: 'tag', params: { tagId: tag } }] } } } }), async () => {
  const [a, b, c, d] = list;
  const press = (s, x) => w.click(x, 167 + line(s));
  await step('star', 'button in the row', () => press(a, 523), flags(a, STAR));
  await step('read', 'button in the row', () => press(a, 547), flags(a, SEEN));
  await step('tag', 'button in the row', () => press(a, 618), ['+ tags: Bills 1']);
  await step('untag', 'button in the row', () => press(a, 618), ['- tags: Bills 1']);
  await step('archive', 'button in the row', () => press(a, 571), kept(a));
  await step('delete', 'button in the row, then yes', async () => { await press(b, 595); await sleep(500); await yes(); }, moved(b, 'Trash'));
  gone(b);
  await step('archive', 'swipe to the left', async () => { await w.drag(560, 190 + line(c), 420, 190 + line(c)); await sleep(500); await w.click(623, 167 + line(c)); }, kept(c));
  await step('read', 'swipe to the right', async () => { await w.drag(380, 190 + line(d), 520, 190 + line(d)); await sleep(500); await w.click(306, 167 + line(d)); }, flags(d, SEEN));
});

const MENU = { archive: 214, read: 251, star: 288, move: 473, spam: 510, delete: 667 };
const menu = async (s, what) => { await w.click(450, 190 + line(s), 3); await sleep(500); await w.click(520, MENU[what] + line(s)); await sleep(500); };
await scene('menu', () => ({ quickActions: { defaults: { row: { mode: 'menu' } } } }), async () => {
  const [a, b, c] = list;
  await step('read', 'menu', () => menu(a, 'read'), flags(a, SEEN));
  await step('star', 'menu', () => menu(a, 'star'), flags(a, STAR));
  await step('archive', 'menu', () => menu(a, 'archive'), kept(a));
  await step('spam', 'menu', () => menu(b, 'spam'), moved(b, 'Junk'));
  gone(b);
  await step('delete', 'menu, then yes', async () => { await menu(c, 'delete'); await yes(); }, moved(c, 'Trash'));
  await step('not spam', 'Junk, menu', async () => { await w.click(535, 89); await sleep(2000); await w.click(450, 190, 3); await sleep(500); await w.click(520, 214); }, [`- ann/Junk: ${b}`, `+ ann/INBOX: ${b}`]);
});
await scene('reading only', () => ({}), async () => {
  await w.close();
  w.show(['--read-only']);
  await sleep(6000);
  const [a, b] = list;
  await step('open', 'a click, then three seconds', async () => { await open(a); await sleep(3200); });
  w.shot('reading-only');
  for (const what of ['star', 'archive', 'delete']) await step(what, 'toolbar', () => tool(what));
  await step('star', 's', () => w.key('s'));
  w.shot('reading-only-s');
  await w.key('Escape', 'Escape');
  await step('spam', 'wheel', () => wheel(b, 'spam'));
});

const TO = { mail: 'new@example.com', x: 300 };
const sent = (who, to, subject) => [`+ left: ${to} ${subject}`, `+ ${who}/Sent: ${subject} \\Seen`];
const write = async subject => { await w.click(127, 84); await sleep(1500); await w.type(TO.mail); await w.key('Tab'); await w.click(300, 268); await w.type(subject); };
const send = () => w.click(795, 635);
await scene('compose', () => ({ markAsReadMode: 'manual' }), async () => {
  const [a, b] = list, last = list[13], draft = [`+ ann/vault/Drafts: Hello there`];
  await step('a draft is kept', 'written, not closed', () => write('Hello there'), draft);
  await step('closed', 'X, Save draft', async () => { await w.click(867, 28); await sleep(900); await w.click(514, 384); await sleep(1500); });
  await step('opened again and thrown away', 'Drafts, the row, Discard', async () => { await w.click(483, 89); await sleep(2000); await w.click(450, 190); await sleep(2000); await w.click(701, 635); await sleep(900); w.shot('discard'); await w.click(412, 384); await sleep(1500); }, back(draft));
  await w.click(332, 89); await sleep(1500);
  await step('send, then undo', 'Send, Undo', async () => { await write('Second'); await send(); await sleep(1500); await w.click(880, 842); await sleep(7000); }, [`+ ann/vault/Drafts: Second`]);
  await step('send', 'Send, five seconds', async () => { await send(); await sleep(6000); }, [`- ann/vault/Drafts: Second`, ...sent('ann', TO.mail, 'Second')]);
  await step('reply', 'toolbar, Send', async () => { await open(a); await tool('reply'); await sleep(2500); await w.click(389, 636); await sleep(6000); }, [...flags(a, ['\\Answered']), ...sent('ann', 'sender14@example.com', `Re: ${a}`)]);
  await step('reply', 'wheel, Send', async () => { await w.key('Escape'); await wheel(b, 'reply'); await sleep(2500); await w.click(389, 636); await sleep(6000); }, [...flags(b, ['\\Answered']), ...sent('ann', 'sender13@example.com', `Re: ${b}`)]);
  await step('forward with its two files', 'toolbar, Send', async () => {
    await w.key('Escape', 'Escape', 'Home'); for (let i = 0; i < 14; i++) await w.key('j'); await sleep(1000);
    await tool('forward'); await sleep(2500); await w.type('fwd@example.com'); await w.key('Tab'); await sleep(500); w.shot('forward'); await w.click(389, 636); await sleep(6000);
    for (const f of ['pixel.png', 'blank.pdf']) if (!w.sent().at(-1).includes(f)) throw Error(`${f} was not sent`);
  }, [...flags(last, ['$Forwarded']), ...sent('ann', 'fwd@example.com', `Fwd: ${last}`)]);
});

// The server does it and its answer is lost; or nobody is there for a while. Done once or not at all, and to this mail only.
await scene('faults', () => ({ markAsReadMode: 'manual' }), async () => {
  const [a, b, c, d] = list, { imap, smtp } = w.boxes[0];
  const lost = async act => { imap.set('delay', 2500); await act(); await sleep(1500); imap.drop(); imap.set('pass'); await sleep(15000); };
  const away = async act => { imap.set('refuse'); await act(); await sleep(6000); imap.set('pass'); await sleep(20000); };
  await step('star, the answer lost', 'wheel', () => lost(() => wheel(a, 'star')), flags(a, STAR), []);
  await step('move, the answer lost', 'wheel, the list', () => lost(async () => { await wheel(b, 'move'); await (await sleep(300), w.shot("list"), w.click(372, 496)); }), moved(b, 'Projects'), []);
  w.shot('after-lost-move');
  await w.click(150, 32); await sleep(6000);
  if (where(b)[0].endsWith('Projects')) gone(b);
  await step('delete, the answer lost', 'wheel, then yes', () => lost(async () => { await wheel(c, 'delete'); await yes(); }), moved(c, 'Trash'), []);
  w.shot('after-lost-delete');
  await w.click(150, 32); await sleep(6000);
  if (where(c)[0].endsWith('Trash')) gone(c);
  await step('delete, nobody there', 'wheel, then yes', () => away(async () => { await wheel(d, 'delete'); await yes(); }), moved(d, 'Trash'), []);
  w.shot('after-away');
  await step('send, the answer lost', 'Send', async () => { await write('Once only'); smtp.set('delay', 1500); await send(); for (let i = 0; i < 60 && !w.sent().length; i++) await sleep(300); smtp.drop(); smtp.set('pass'); await sleep(45000); w.shot('after-lost-send'); }, sent('ann', TO.mail, 'Once only'), ['+ left: new@example.com Once only'], ['+ left: new@example.com Once only', '+ ann/vault/Drafts: Once only']);
});

const bad = results.filter(r => !r.ok).length;
console.log(`${results.length - bad} of ${results.length} as wanted`);
process.exit(bad ? 1 : 0);
