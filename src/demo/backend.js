/*
 * Browser-only MailVault backend.
 *
 * This deliberately owns every mutable demo fact. The production React
 * components still talk through their normal API/native seams; the demo entry
 * swaps those seams for this deterministic session so no account, credential,
 * network, billing or telemetry request can escape the page.
 */

import { createDemoRecords } from './records.js';
import { accounts, extraMessages } from './workspaceProfile.js';
const ACCOUNT_IDS = accounts.map(a => a.id);
import { restorePictures, shortenPictures } from '../utils/heavyData.js';
import { prepareDemoCompose, checkDemoCompose } from './composePrep.js';
import { buildEnrichmentMessages } from './enrichmentFixtures.js';

const clone = value => typeof structuredClone === 'function'
  ? structuredClone(value)
  : JSON.parse(JSON.stringify(value));

// Backend rows expose account/custody getters for the production UI. Those
// runtime references do not belong in the browser workspace record; restore
// recreates them from the stable account id and preserves all message/MIME
// fields, including attachment bytes.
const serializeMessage = message => {
  const { account, custody, isArchived, isLocal, ...stored } = message;
  return clone(stored);
};

const key = (accountId, mailbox, uid) => `${accountId}|${mailbox}|${uid}`;
// The daemon's rule for a delete (message_delete.rs, core actions/policy.rs):
// `auto` moves a message to Trash from any folder but Trash, and removes one
// in Trash for good. No mode at all is a move to Trash, as in the daemon.
const demoDeleteGoesToTrash = (mode, mailbox) => (mode ?? 'trash') === 'trash'
  || (mode === 'auto' && mailbox !== 'Trash');

class DemoUnsupportedError extends Error {
  constructor(command) {
    super(`This demo cannot perform “${command}” in a browser. The desktop app performs it locally.`);
    this.name = 'DemoUnsupportedError';
    this.code = 'DEMO_UNSUPPORTED';
    this.command = command;
    this.simulated = false;
  }
}

const account = (id, name, email) => ({
  id, name, email, authType: 'password', password: 'demo-only',
  imapHost: 'demo.invalid', imapPort: 993, smtpHost: 'demo.invalid', smtpPort: 465,
  secure: true, sentFolder: 'Sent', demo: true,
});

const ACCOUNTS = Object.freeze(accounts.map(({ id, name, email }) => account(id, name, email)));

const MAILBOXES = Object.freeze([
  { path: 'INBOX', name: 'Inbox', delimiter: '/', flags: ['\\HasNoChildren'], specialUse: '\\Inbox' },
  { path: 'Sent', name: 'Sent', delimiter: '/', flags: ['\\HasNoChildren', '\\Sent'], specialUse: '\\Sent' },
  { path: 'Drafts', name: 'Drafts', delimiter: '/', flags: ['\\HasNoChildren', '\\Drafts'], specialUse: '\\Drafts' },
  { path: 'Archive', name: 'Archive', delimiter: '/', flags: ['\\HasNoChildren', '\\Archive'], specialUse: '\\Archive' },
  { path: 'Trash', name: 'Trash', delimiter: '/', flags: ['\\HasNoChildren', '\\Trash'], specialUse: '\\Trash' },
  { path: 'Clients', name: 'Clients', delimiter: '/', flags: [], children: [
    { path: 'Clients/Skewer', name: 'Skewer', delimiter: '/', flags: ['\\HasNoChildren'] },
    { path: 'Clients/Tenderloin', name: 'Tenderloin', delimiter: '/', flags: ['\\HasNoChildren'] },
  ] },
  { path: 'Suppliers', name: 'Suppliers', delimiter: '/', flags: ['\\HasNoChildren'] },
]);

const plain = ({ name, address }) => ({ name, address });
const html = text => `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:620px;line-height:1.6"><p>${text.replace(/\n/g, '</p><p>')}</p></div>`;
// A real one-page PDF keeps the attachment preview useful in a static demo.
// The previous zero-page placeholder made Chrome's PDF viewer reject it.
const DEMO_PDF_BASE64 = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0OCA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDM2IDEyMCBUZCAoTWFpbFZhdWx0IGRlbW8pIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAyNDEgMDAwMDAgbiAKMDAwMDAwMzM2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDA2CiUlRU9GCg==';

function makeMessage({ accountId, mailbox = 'INBOX', uid, from, to = null, cc = [], bcc = [], subject, text, htmlContent = null, multipartAlternative = false, daysAgo = 0, dateOverride = null, unread = false, flagged = false, vault = false, server = true, attachment = null, attachments = [], threadId = null, inReplyTo = null, references = [], messageId = null }, sessionNow) {
  const date = dateOverride || new Date(sessionNow - daysAgo * 86400000).toISOString();
  const acct = ACCOUNTS.find(item => item.id === accountId);
  const resolvedMessageId = messageId || `<demo-${accountId}-${uid}@mailvault.demo>`;
  const recipients = to == null
    ? [plain({ name: acct.name, address: acct.email })]
    : (Array.isArray(to) ? to : String(to).split(',').map(address => plain({ name: '', address: address.trim() })).filter(item => item.address));
  const formatMimeAddress = item => item?.name
    ? `"${String(item.name).replace(/["\\\r\n]/g, '')}" <${item.address}>`
    : item?.address || '';
  const boundary = `demo-alt-${accountId}-${uid}`;
  const bodyMime = multipartAlternative && htmlContent
    ? [`Content-Type: multipart/alternative; boundary="${boundary}"`, '', `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', text, `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', htmlContent, `--${boundary}--`]
    : ['Content-Type: text/plain; charset=UTF-8', '', text];
  const normalizedAttachments = [ ...(attachment ? [attachment] : []), ...attachments ].map(item => ({
    ...item,
    filename: item.filename || item.name,
    contentType: item.contentType || item.mimeType || 'application/octet-stream',
    content: item.mimeType === 'application/pdf' || item.contentType === 'application/pdf'
      ? DEMO_PDF_BASE64
      : item.contentBase64 || item.content,
  }));
  const normalizedAttachment = normalizedAttachments[0] ? {
    ...normalizedAttachments[0],
  } : null;
  const attachmentHeader = normalizedAttachments.length
    ? `X-MailVault-Demo-Attachments: ${btoa(unescape(encodeURIComponent(JSON.stringify(normalizedAttachments.map(({ content, ...item }) => item)))) )}`
    : null;
  const raw = [
    `From: ${formatMimeAddress(from)}`, `To: ${recipients.map(formatMimeAddress).join(', ')}`,
    ...(cc?.length ? [`Cc: ${cc.map(formatMimeAddress).join(', ')}`] : []),
    ...(bcc?.length ? [`Bcc: ${bcc.map(formatMimeAddress).join(', ')}`] : []),
    `Subject: ${subject}`,
    `Date: ${date}`, `Message-ID: ${resolvedMessageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(references.length ? [`References: ${references.join(' ')}`] : []),
    'MIME-Version: 1.0', ...(htmlContent && multipartAlternative ? [`X-MailVault-Demo-HTML: ${btoa(unescape(encodeURIComponent(htmlContent)))}`] : []),
    ...(attachmentHeader ? [attachmentHeader] : []), ...bodyMime,
  ].join('\r\n');
  return {
    id: `demo-${accountId}-${mailbox}-${uid}`, accountId, account: acct, mailbox, uid,
    _accountId: accountId, _mailbox: mailbox, _accountEmail: acct.email,
    from, to: recipients, cc, bcc, subject, text, html: htmlContent || html(text),
    snippet: text.split('\n')[0], date, internalDate: date, messageId: resolvedMessageId,
    flags: [ ...(unread ? [] : ['\\Seen']), ...(flagged ? ['\\Flagged'] : []) ],
    vaultFlags: vault ? ['archived', ...(unread ? [] : ['seen']), ...(flagged ? ['flagged'] : [])] : [],
    hasAttachments: normalizedAttachments.length > 0, attachments: normalizedAttachments,
    rawSource: raw, rawSourceBase64: btoa(unescape(encodeURIComponent(raw))),
    serverPresent: server, vaultPresent: vault, threadId, inReplyTo, references: [...references],
    _origin: vault ? 'local' : null, serverDeleted: false, serverAbsent: !server,
    get custody() { return this.serverPresent && this.vaultPresent ? 'both' : this.serverPresent ? 'server' : 'local-only'; },
    get isArchived() { return this.vaultPresent; }, get isLocal() { return this.vaultPresent; },
    source: server ? 'server' : 'local', localId: `${accountId}-${mailbox}-${uid}`,
  };
}

const STUDIO_SENDERS = [
  ['Mara Cole', 'mara@northstar.example'],
  ['Ivo Chen', 'ivo@skewer.example'],
  ['June Atelier', 'hello@juneatelier.example'],
  ['Lena Ortiz', 'lena@tenderloin.type'],
  ['Theo Park', 'theo@fieldnotes.example'],
  ['Mina Shah', 'mina@paperplane.example'],
  ['Owen Price', 'owen@quietsignal.example'],
  ['Sora Kim', 'sora@northstar.example'],
].map(([name, address]) => plain({ name, address }));

// Calendar dates keep the expanded fixture useful for Explorer and Insights:
// the primary Inbox spans five years and every month without drifting into the
// future as the browser session moves forward.
const calendarDate = (sessionNow, index) => {
  const current = new Date(sessionNow);
  const month = index % 12;
  let year = current.getUTCFullYear() - Math.floor(index / 12);
  if (year === current.getUTCFullYear() && month >= current.getUTCMonth()) year -= 1;
  const day = 3 + ((index * 7) % 24);
  if (year === current.getUTCFullYear() && month === current.getUTCMonth() && day >= current.getUTCDate()) year -= 1;
  return new Date(Date.UTC(year, month, day, 12, 15, 0)).toISOString();
};

const PRIMARY_INBOX_EXPANDED = [
  ['Spring campaign brief', 'Mara has the first pass ready for the spring launch. The audience notes are in the final paragraph.', null, '<demo-spring-001@mailvault.demo>'],
  ['A quieter homepage for May', 'I softened the headline and kept the case study above the fold. The new copy is ready to review.'],
  ['Colour tokens for the studio kit', 'The warm graphite and saffron tokens now share the same contrast ratio across the kit.'],
  ['Print slot confirmed for Thursday', 'The press has reserved the afternoon slot. Please send the approved proof before lunch.'],
  ['Notes from the client workshop', 'Three themes surfaced: fewer labels, more breathing room, and a clearer handoff at the end.'],
  ['The short list for photography', 'I narrowed the options to the window light set and the close crop. Both work with the new palette.'],
  ['Invoice routing question', 'Should the production invoice go to Studio Accounts or directly to the client contact?'],
  ['Copy edit: product story', 'The opening now starts with the customer problem instead of our process. It reads much more naturally.'],
  ['Packaging mockup feedback', 'The smaller mark holds up at postage size. I left two notes on the inside flap for the next round.', 'creative-review', '<demo-creative-001@mailvault.demo>'],
  ['Re: Packaging mockup feedback', 'Agreed on the smaller mark. I will update the dieline and send a clean proof this afternoon.', 'creative-review', '<demo-creative-002@mailvault.demo>', '<demo-creative-001@mailvault.demo>'],
  ['A fresh set of social crops', 'The square, portrait, and story crops are in the same folder and keep the subject centered.'],
  ['Monday production check-in', 'No blockers from print or type. The only open question is which paper stock gets the final sign-off.'],
  ['Typeface licence renewal reminder', 'The studio licence renews this month. I added the seat count and current project list below.'],
  ['Two ways to simplify the navigation', 'Option A groups by client; option B keeps the current order and adds a compact project index.'],
  ['The redline on page six', 'The legal note needs one sentence removed before this goes to the printer. Everything else is approved.'],
  ['Summer menu photography', 'The overhead set is warmer than the side set and gives the dishes a little more depth.'],
  ['A note about the new paper stock', 'The uncoated sample takes the dark green beautifully, although the small caption needs a touch more weight.'],
  ['Studio away day details', 'We have a table booked near the station and a loose plan for the afternoon walk.'],
  ['Approved: launch checklist', 'The checklist is signed off. I marked the press proof and analytics handoff as complete.'],
  ['A question about alt text', 'Could you describe the hands and the printed card rather than the setting? That gives screen readers the useful detail.'],
  ['The September release window', 'Tuesday morning is still the best option. I will hold the staging link until the final review.'],
  ['Deck for the partner review', 'The new first slide makes the business case clearer. The rest of the deck can stay as it is.'],
  ['A small fix to the contact sheet', 'The last two names were swapped. I corrected them and added the preferred pronunciation notes.'],
  ['Editorial calendar, next quarter', 'I placed the customer story in week two and left room for one timely announcement at month end.'],
  ['Photo usage confirmation', 'The photographer confirmed web and print usage for the selected images through the end of next year.', null, '<demo-usage-001@mailvault.demo>'],
  ['Re: photo usage confirmation', 'Perfect, thank you. I have added the usage line to the campaign record and sent it to the client.', 'usage-check', '<demo-usage-002@mailvault.demo>', '<demo-usage-001@mailvault.demo>'],
  ['The workshop handout is ready', 'The handout has fewer steps, bigger examples, and a blank page for notes at the back.'],
  ['Questions from the type team', 'They need the final language list and a decision on whether numerals use oldstyle figures.'],
  ['A practical backup checklist', 'I wrote a short checklist for before a client closes a project: exports, licences, proofs, and approvals.'],
  ['New hours for the shared studio', 'The front desk is staffed until seven on weekdays. Weekend access still needs a booking.'],
  ['The calm version of the launch email', 'This draft keeps the announcement direct and gives the reader one clear thing to do next.'],
  ['A note from the paper supplier', 'The next delivery is arriving two days early. They included a sample of the heavier cover stock.'],
  ['Client portal labels', 'I replaced “files” with “deliverables” and “notes” with “conversation” in the portal navigation.'],
  ['Holiday coverage plan', 'Mara will cover approvals on Tuesday, and I can pick up anything urgent on Thursday afternoon.'],
  ['A better way to show progress', 'The progress summary is easier to scan when completed work appears first and open questions stay grouped below.'],
  ['Final proof naming convention', 'The team agreed on client-project-version-date, which should keep old proofs from getting mixed into deliveries.', null, '<demo-proofs-001@mailvault.demo>'],
  ['Re: final proof naming convention', 'I updated the shared folder and renamed the two older proofs so search finds the current one first.', 'proofs', '<demo-proofs-002@mailvault.demo>', '<demo-proofs-001@mailvault.demo>'],
  ['A compact guide to the colour system', 'The guide now explains when to use tint, shade, and contrast instead of showing every token at once.'],
  ['The little details in the footer', 'I aligned the legal line with the content grid and gave the contact link a little more room.'],
  ['Planning the autumn case study', 'The interview is scheduled for next week. I drafted questions around the before-and-after decisions.'],
  ['A note for the developer handoff', 'The component states are documented alongside the examples so the implementation has one source of truth.'],
  ['The final list of launch partners', 'I checked each logo against the current agreement and removed the one whose usage window ended.'],
  ['A small accessibility review', 'Keyboard order is clean now, and the focus ring remains visible against both hero backgrounds.'],
  ['What changed in the October brief', 'The audience is narrower, the promise is more concrete, and the proof point moved to the first section.'],
  ['A useful reply from the printer', 'They can match the spot colour if we provide the swatch with the final PDF.'],
  ['The winter workshop invitation', 'I kept the invitation short and included the train times so people can decide quickly.'],
  ['A note on archive labels', 'The new labels describe the project stage rather than the file type, which makes old work much easier to find.'],
  ['The January planning board', 'I added the three confirmed projects and left the fourth column open for the spring brief.', null, '<demo-planning-001@mailvault.demo>'],
  ['Re: January planning board', 'The spring brief can take the open column. I will add its milestones after the client call.', 'planning', '<demo-planning-002@mailvault.demo>', '<demo-planning-001@mailvault.demo>'],
  ['A tidy handoff before the break', 'The source files, approvals, and usage notes are all together in the project folder.'],
  ['Notes from the winter review', 'The strongest work is still the simplest. I captured that principle in the first page of the review.'],
  ['A new rhythm for weekly updates', 'I suggest a short Monday note with decisions first, links second, and questions at the end.'],
  ['The March content map', 'The map connects each story to one audience question and leaves space for a timely studio note.'],
  ['A final question about the archive', 'Should completed projects keep their original client folder, or move to the shared archive after handoff?'],
  ['Ready for the next review', 'The latest pass is in the shared folder. I highlighted only the decisions that still need a response.'],
];

const SECONDARY_EXPANDED = [
  { account: 0, mailbox: 'Clients/Skewer', uid: 560, from: ['Skewer Press', 'print@skewer.example'], subject: 'Stock sample for the summer run', text: 'The new stock has a softer tooth and keeps the small caption legible.', vault: true, dateIndex: 60 },
  { account: 0, mailbox: 'Clients/Skewer', uid: 561, from: ['Ivo Chen', 'ivo@skewer.example'], subject: 'Proof table booked for Tuesday', text: 'The proof table is ready at ten. Bring the colour swatches and the signed cover note.', vault: true, dateIndex: 61, messageId: '<demo-skewer-001@mailvault.demo>' },
  { account: 0, mailbox: 'Clients/Skewer', uid: 562, from: ['Skewer Press', 'print@skewer.example'], subject: 'Re: Proof table booked for Tuesday', text: 'I have the swatches and will bring the revised crop marks.', vault: true, dateIndex: 62, threadId: 'skewer-proof', messageId: '<demo-skewer-002@mailvault.demo>', inReplyTo: '<demo-skewer-001@mailvault.demo>' },
  { account: 0, mailbox: 'Clients/Tenderloin', uid: 563, from: ['Lena Ortiz', 'lena@tenderloin.type'], subject: 'Type specimen delivery', text: 'The specimen is ready with the licence notes and alternate numeral styles.', vault: true, dateIndex: 63, messageId: '<demo-type-001@mailvault.demo>' },
  { account: 0, mailbox: 'Clients/Tenderloin', uid: 564, from: ['Tenderloin Type', 'studio@tenderloin.type'], subject: 'Re: Type specimen delivery', text: 'The alternate numerals look good. Please include both sets in the client package.', vault: true, dateIndex: 64, threadId: 'type-specimen', messageId: '<demo-type-002@mailvault.demo>', inReplyTo: '<demo-type-001@mailvault.demo>' },
  { account: 0, mailbox: 'Archive', uid: 565, from: ['June Atelier', 'hello@juneatelier.example'], subject: 'Archived spring campaign notes', text: 'The spring notes are complete and ready for reference during the autumn brief.', vault: true, server: false, dateIndex: 65 },
  { account: 0, mailbox: 'Archive', uid: 566, from: ['Theo Park', 'theo@fieldnotes.example'], subject: 'Old project handoff', text: 'A clean record of the decisions, approvals, and final delivery links.', vault: true, server: false, dateIndex: 66 },
  { account: 0, mailbox: 'Sent', uid: 567, from: ['Rowan Marsh', 'rowan@primecut.studio'], to: [plain({ name: 'Mara Cole', address: 'mara@northstar.example' })], subject: 'Re: Spring campaign brief', text: 'The direction is approved. I will send the updated brief after the client review.', vault: true, dateIndex: 0, threadId: 'spring-brief', messageId: '<demo-spring-002@mailvault.demo>', inReplyTo: '<demo-spring-001@mailvault.demo>' },
  { account: 0, mailbox: 'Suppliers', uid: 568, from: ['Paper Supply Co', 'orders@paper.example'], subject: 'Cover stock availability', text: 'The heavier cover stock is available for the next production run.', vault: false, dateIndex: 68, messageId: '<demo-paper-001@mailvault.demo>' },
  { account: 0, mailbox: 'Suppliers', uid: 569, from: ['Paper Supply Co', 'orders@paper.example'], subject: 'Re: Cover stock availability', text: 'Please hold ten sheets for the next proof while we confirm the final quantity.', vault: false, dateIndex: 69, threadId: 'paper-stock', messageId: '<demo-paper-002@mailvault.demo>', inReplyTo: '<demo-paper-001@mailvault.demo>' },
  { account: 0, mailbox: 'Clients/Skewer', uid: 570, from: ['Ivo Chen', 'ivo@skewer.example'], subject: 'The final press checklist', text: 'Bleed, stock, crop marks, and delivery labels are all checked.', vault: true, dateIndex: 70, attachment: { name: 'press-checklist.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } },
  { account: 0, mailbox: 'Clients/Tenderloin', uid: 571, from: ['Tenderloin Type', 'studio@tenderloin.type'], subject: 'Licence seats updated', text: 'The seat count now matches the current team and the renewal date is recorded.', vault: false, dateIndex: 71 },
  { account: 1, mailbox: 'INBOX', uid: 330, from: ['Ida Marsh', 'ida.marsh@fastmail.example'], subject: 'Sunday walk and coffee', text: 'The weather looks kind. I found a route that ends near the little bakery.', vault: true, dateIndex: 72, messageId: '<demo-weekend-001@mailvault.demo>' },
  { account: 1, mailbox: 'INBOX', uid: 331, from: ['Brine & Board', 'bookings@brineandboard.com'], subject: 'Your table is ready to confirm', text: 'We can keep the window table until Thursday evening.', vault: false, dateIndex: 73 },
  { account: 1, mailbox: 'INBOX', uid: 332, from: ['Ida Marsh', 'ida.marsh@fastmail.example'], subject: 'Re: Sunday walk and coffee', text: 'That route sounds perfect. I will bring the camera and meet you by the bridge.', vault: true, dateIndex: 74, threadId: 'weekend', messageId: '<demo-weekend-002@mailvault.demo>', inReplyTo: '<demo-weekend-001@mailvault.demo>' },
  { account: 1, mailbox: 'INBOX', uid: 333, from: ['Grill Theory', 'hello@grilltheory.co'], subject: 'Workshop recipe notes', text: 'The recipe notes are attached to your booking and include the substitutions we discussed.', vault: true, dateIndex: 75, attachment: { name: 'recipe-notes.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } },
  { account: 1, mailbox: 'INBOX', uid: 334, from: ['Nadia Wells', 'nadia@bookclub.example'], subject: 'Next month book choice', text: 'The group chose a short novel with a very good final chapter.', vault: false, dateIndex: 76 },
  { account: 1, mailbox: 'Archive', uid: 335, from: ['Ida Marsh', 'ida.marsh@fastmail.example'], subject: 'A note from the old flat', text: 'Found this while clearing the archive. It still made me laugh.', vault: true, server: false, dateIndex: 77 },
  { account: 1, mailbox: 'Sent', uid: 336, from: ['Rowan Marsh', 'rowan.marsh@gmail.com'], to: [plain({ name: 'Ida Marsh', address: 'ida.marsh@fastmail.example' })], subject: 'Re: Sunday walk and coffee', text: 'I will be there at ten. Looking forward to it.', vault: true, dateIndex: 78, threadId: 'weekend', messageId: '<demo-weekend-003@mailvault.demo>', inReplyTo: '<demo-weekend-002@mailvault.demo>' },
  { account: 1, mailbox: 'INBOX', uid: 337, from: ['Local Market', 'hello@market.example'], subject: 'Your Saturday order', text: 'The order is packed and will be ready at the collection desk.', vault: true, dateIndex: 79 },
  { account: 1, mailbox: 'INBOX', uid: 338, from: ['Ida Marsh', 'ida.marsh@fastmail.example'], subject: 'A recipe worth keeping', text: 'I wrote down the lemon and olive version before I forgot the proportions.', vault: true, dateIndex: 87 },
  { account: 2, mailbox: 'INBOX', uid: 430, from: ['Dario Vella', 'dario@rackandrind.com'], subject: 'Payment receipt for invoice 0119', text: 'The receipt is attached and the account is now marked paid.', vault: true, dateIndex: 80, messageId: '<demo-invoice-002@rackandrind.com>', attachment: { name: 'payment-receipt.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } },
  { account: 2, mailbox: 'INBOX', uid: 431, from: ['Studio Bank', 'notices@studiobank.example'], subject: 'Monthly account notice', text: 'The monthly notice is available in your secure account archive.', vault: false, dateIndex: 81, messageId: '<demo-account-001@mailvault.demo>' },
  { account: 2, mailbox: 'INBOX', uid: 432, from: ['Dario Vella', 'dario@rackandrind.com'], subject: 'Re: Payment receipt for invoice 0119', text: 'Thanks for confirming. I have added the receipt to the project record.', vault: true, dateIndex: 82, threadId: 'invoice', messageId: '<demo-invoice-003@rackandrind.com>', inReplyTo: '<demo-invoice-002@rackandrind.com>' },
  { account: 2, mailbox: 'Archive', uid: 433, from: ['Butcher\'s Ledger', 'statements@butchersledger.co'], subject: 'July statement archive', text: 'The July statement is retained for the annual accounts review.', vault: true, server: false, dateIndex: 83 },
  { account: 2, mailbox: 'Sent', uid: 434, from: ['Studio Accounts', 'accounts@primecut.studio'], to: [plain({ name: 'Studio Bank', address: 'notices@studiobank.example' })], subject: 'Re: Monthly account notice', text: 'Thank you. We have filed the notice with the rest of the monthly records.', vault: true, dateIndex: 84, threadId: 'account-notice', messageId: '<demo-account-002@mailvault.demo>', inReplyTo: '<demo-account-001@mailvault.demo>' },
  { account: 2, mailbox: 'INBOX', uid: 435, from: ['Studio Bank', 'notices@studiobank.example'], subject: 'Security review reminder', text: 'Please review the account contact details before the end of the quarter.', vault: false, dateIndex: 85 },
  { account: 2, mailbox: 'INBOX', uid: 436, from: ['Dario Vella', 'dario@rackandrind.com'], subject: 'Accounts handoff complete', text: 'The account handoff is complete and all receipts are filed under the project.', vault: true, dateIndex: 86 },
  { account: 2, mailbox: 'INBOX', uid: 437, from: ['Studio Bank', 'notices@studiobank.example'], subject: 'Quarterly account summary', text: 'The quarterly summary is ready for the studio records and year-end review.', vault: false, dateIndex: 88 },
];

function seedMessages(sessionNow) {
  const [studio, personal, billing] = ACCOUNT_IDS;
  const hero = [
    makeMessage({ accountId: studio, uid: 201, from: plain({ name: 'Ana Brandt', address: 'ana@sizzlemedia.co' }), subject: 'Round three is ready for the client', text: 'The hero is warmer, the smoke is calmer, and the final artwork is attached.', daysAgo: 0, unread: true, vault: true, attachment: { name: 'round-three.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 }, threadId: 'launch', messageId: '<demo-launch-001@smokehouse.design>' }, sessionNow),
    makeMessage({ accountId: studio, uid: 202, from: plain({ name: 'MeatPad', address: 'release@meatpad.app' }), subject: 'Your weekly workspace digest', text: 'Four files changed since Monday. The release notes are ready to review.', daysAgo: 1, unread: true, vault: false }, sessionNow),
    makeMessage({ accountId: studio, uid: 203, from: plain({ name: 'Nell Okafor', address: 'nell@smokehouse.design' }), subject: 'Rack & Rind — launch campaign, round three', text: 'Can we get the final artwork to Skewer by Thursday? They print Friday.\n\nNell', daysAgo: 2, vault: true, threadId: 'launch', messageId: '<demo-launch-002@smokehouse.design>', inReplyTo: '<demo-launch-001@smokehouse.design>', references: ['<demo-launch-001@smokehouse.design>'] }, sessionNow),
    makeMessage({ accountId: studio, uid: 204, from: plain({ name: 'Rowan Marsh', address: 'rowan@primecut.studio' }), to: [plain({ name: 'Nell Okafor', address: 'nell@smokehouse.design' })], mailbox: 'Sent', subject: 'Re: Rack & Rind — launch campaign, round three', text: 'Taking a pass at the warmer hero now. I will send the final by Thursday.\n\nRowan', daysAgo: 2, vault: true, threadId: 'launch', inReplyTo: '<demo-launch-002@smokehouse.design>', references: ['<demo-launch-001@smokehouse.design>', '<demo-launch-002@smokehouse.design>'] }, sessionNow),
    makeMessage({ accountId: studio, uid: 205, from: plain({ name: 'Priya Raines', address: 'priya@tenderloin.type' }), subject: 'Brisket Sans — licence renews 4 September', text: 'Five seats are ready to renew. The invoice is attached for your records.', daysAgo: 4, vault: true, flagged: true, attachment: { name: 'invoice-0119.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } }, sessionNow),
    makeMessage({ accountId: studio, uid: 206, from: plain({ name: "Butcher's Ledger", address: 'statements@butchersledger.co' }), subject: 'August statement — Prime Cut Studio', text: 'Your August statement is attached. The closing balance is unchanged.', daysAgo: 7, vault: false }, sessionNow),
    makeMessage({ accountId: studio, uid: 207, from: plain({ name: 'Cleaver Cloud', address: 'billing@cleavercloud.io' }), subject: 'Storage report: 18% remaining', text: 'Your workspace has 18% storage remaining. See the report for details.', daysAgo: 8, server: false, vault: true }, sessionNow),
    makeMessage({ accountId: studio, mailbox: 'Clients/Skewer', uid: 208, from: plain({ name: 'Skewer Press', address: 'print@skewer.example' }), subject: 'Proof notes for Friday run', text: 'The crop marks are clean. Please approve the stock before noon.', daysAgo: 46, vault: true, attachment: { name: 'proof.png', mimeType: 'image/png', size: 68, contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } }, sessionNow),
    makeMessage({ accountId: studio, mailbox: 'Clients/Tenderloin', uid: 209, from: plain({ name: 'Tenderloin Type', address: 'studio@tenderloin.type' }), subject: 'Brand system handoff', text: 'The source package is in the shared vault, with the type licence notes.', daysAgo: 124, server: false, vault: true }, sessionNow),
    makeMessage({ accountId: personal, uid: 301, from: plain({ name: 'Brine & Board', address: 'bookings@brineandboard.com' }), subject: 'Saturday, 20:00 — the usual table', text: 'Held for four. The kitchen is doing the short rib again.', daysAgo: 0, unread: true, vault: true }, sessionNow),
    makeMessage({ accountId: personal, uid: 302, from: plain({ name: 'Ida Marsh', address: 'ida.marsh@fastmail.example' }), subject: 'Photos from the weekend', text: 'Sending the good ones only. The rest are of my thumb.', daysAgo: 3, vault: false }, sessionNow),
    makeMessage({ accountId: personal, uid: 303, from: plain({ name: 'Grill Theory', address: 'hello@grilltheory.co' }), subject: 'Your workshop place is confirmed', text: 'Saturday the 12th, 10:00. Bring an apron and low expectations.', daysAgo: 5, vault: true }, sessionNow),
    makeMessage({ accountId: personal, mailbox: 'Archive', uid: 304, from: plain({ name: 'Ida Marsh', address: 'ida.marsh@fastmail.example' }), subject: 'The house keys', text: 'Found them in the blue coat. Again.', daysAgo: 286, server: false, vault: true }, sessionNow),
    makeMessage({ accountId: billing, uid: 401, from: plain({ name: "Butcher's Ledger", address: 'statements@butchersledger.co' }), subject: 'August statement — Prime Cut Studio', text: 'Your August statement is attached. Closing balance is unchanged.', daysAgo: 1, vault: true, attachment: { name: 'statement-august.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } }, sessionNow),
    makeMessage({ accountId: billing, uid: 402, from: plain({ name: 'Dario Vella', address: 'dario@rackandrind.com' }), subject: 'Invoice 0119 — scheduled for the 30th', text: 'Approved and scheduled for the 30th. Accounts have it.', daysAgo: 3, unread: true, vault: false, messageId: '<demo-invoice-001@rackandrind.com>' }, sessionNow),
    makeMessage({ accountId: billing, mailbox: 'Sent', uid: 403, from: plain({ name: 'Studio Accounts', address: 'accounts@primecut.studio' }), to: [plain({ name: 'Dario Vella', address: 'dario@rackandrind.com' })], subject: 'Re: Invoice 0119 — scheduled for the 30th', text: 'Thanks, Dario. We have the payment scheduled.', daysAgo: 2, vault: true, threadId: 'invoice', inReplyTo: '<demo-invoice-001@rackandrind.com>', references: ['<demo-invoice-001@rackandrind.com>'] }, sessionNow),
  ];
  const expandedInbox = PRIMARY_INBOX_EXPANDED.filter((_, index) => ![12, 13, 14, 15].includes(index)).map((item, index) => {
    const [subject, text, threadId, messageId, inReplyTo] = item;
    const sender = STUDIO_SENDERS[index % STUDIO_SENDERS.length];
    const vault = index % 4 !== 1;
    return makeMessage({ accountId: studio, uid: index + 1, from: sender, subject, text, dateOverride: calendarDate(sessionNow, inReplyTo ? Math.max(0, index - 3) : index), unread: index % 7 === 0, flagged: index % 13 === 0, vault, server: !vault || index % 11 !== 0, threadId: threadId || null, messageId: messageId || null, inReplyTo: inReplyTo || null, references: inReplyTo ? [inReplyTo] : [], attachment: index === 5 || index === 31 ? { name: index === 5 ? 'campaign-notes.pdf' : 'handoff.pdf', mimeType: 'application/pdf', size: 589, contentBase64: DEMO_PDF_BASE64 } : null }, sessionNow);
  });
  const expandedSecondary = SECONDARY_EXPANDED.map(item => makeMessage({
    accountId: ACCOUNT_IDS[item.account], mailbox: item.mailbox, uid: item.uid,
    from: plain({ name: item.from[0], address: item.from[1] }), to: item.to || null,
    subject: item.subject, text: item.text, dateOverride: calendarDate(sessionNow, item.inReplyTo ? Math.max(0, item.dateIndex - 3) : item.dateIndex),
    vault: item.vault, server: item.server !== false, threadId: item.threadId || null,
    messageId: item.messageId || null, inReplyTo: item.inReplyTo || null,
    references: item.inReplyTo ? [item.inReplyTo] : [], attachment: item.attachment || null,
  }, sessionNow));
  const enrichment = buildEnrichmentMessages({ sessionNow, accounts: ACCOUNTS, accountIds: ACCOUNT_IDS, makeMessage, plain, demoPdf: DEMO_PDF_BASE64, initialMessages: [...hero, ...expandedInbox, ...expandedSecondary] });
  const generated = [...expandedInbox, ...expandedSecondary, ...enrichment];
  const byMessageId = new Map([...hero, ...generated].map(message => [message.messageId, message]));
  // Keep generated conversations chronologically coherent even when their
  // broad calendar buckets cross a year boundary. Hero rows retain their
  // original dates; generated replies follow their parent by one hour.
  for (const message of [...expandedInbox, ...expandedSecondary]) {
    if (!message.inReplyTo) continue;
    const parent = byMessageId.get(message.inReplyTo);
    if (!parent) continue;
    const parentTime = Date.parse(parent.date);
    if (!Number.isFinite(parentTime)) continue;
    const nextTime = Math.min(parentTime + 3600000, sessionNow - 1000);
    message.date = new Date(nextTime).toISOString();
    message.internalDate = message.date;
    message.rawSource = message.rawSource.replace(/^Date: .*$/m, `Date: ${message.date}`);
    message.rawSourceBase64 = btoa(unescape(encodeURIComponent(message.rawSource)));
  }
  return [...hero, ...generated, ...extraMessages.map(message => makeMessage(message, sessionNow))];
}

/** A demo row as an Insights snapshot's HeaderCopy. */
function insightsCopy(row) {
  return { ...header(row), source: row.vaultPresent ? 'vault' : 'server-cache', origin: row._origin, receivedAt: row.date, sentAt: row.mailbox === 'Sent' ? row.date : null, messageDate: row.date, dateEvidence: { received: 'header', sent: row.mailbox === 'Sent' ? 'header' : 'none' }, serverDeleted: !row.serverPresent, serverAbsent: !row.serverPresent, localMailbox: row.mailbox };
}

function header(message) {
  const { rawSource, rawSourceBase64, html: bodyHtml, text, ...rest } = message;
  return { ...clone(rest), html: bodyHtml, text, flags: [...message.flags], from: clone(message.from), to: clone(message.to), cc: [], bcc: [], attachments: message.attachments?.map(({ content, ...attachment }) => attachment) || [] };
}

const reviveMessage = stored => {
  const row = clone(stored);
  const acct = ACCOUNTS.find(item => item.id === row.accountId);
  if (!acct || !row.accountId || !row.mailbox || row.uid == null || !row.messageId) {
    throw new Error('Invalid demo message in persisted workspace');
  }
  row.account = acct;
  row._accountId = row.accountId;
  row._mailbox = row.mailbox;
  row._accountEmail = acct.email;
  row.flags = Array.isArray(row.flags) ? row.flags : [];
  row.vaultFlags = Array.isArray(row.vaultFlags) ? row.vaultFlags : [];
  row.attachments = Array.isArray(row.attachments) ? row.attachments : [];
  row.to = Array.isArray(row.to) ? row.to : [];
  row.cc = Array.isArray(row.cc) ? row.cc : [];
  row.bcc = Array.isArray(row.bcc) ? row.bcc : [];
  row.references = Array.isArray(row.references) ? row.references : [];
  Object.defineProperties(row, {
    custody: { enumerable: false, configurable: true, get() { return this.serverPresent && this.vaultPresent ? 'both' : this.serverPresent ? 'server' : 'local-only'; } },
    isArchived: { enumerable: false, configurable: true, get() { return this.vaultPresent; } },
    isLocal: { enumerable: false, configurable: true, get() { return this.vaultPresent; } },
  });
  return row;
};

// Preview route `?spam=1`: a Junk folder holding one message.
function seedSpam(sessionNow) {
  return makeMessage({ accountId: ACCOUNT_IDS[0], mailbox: 'Junk', uid: 901, from: plain({ name: 'Ledger Sync', address: 'offers@ledger-sync.example' }), subject: 'Your access is one step away', text: 'Confirm now to keep your access.', daysAgo: 0, vault: false }, sessionNow);
}

export function createDemoBackend({ spam = false, interactiveLessons = false, initialSettings = {}, initialPendingOperation = null, now = () => Date.now() } = {}) {
  const sessionNow = now();
  const lessons = new Map();
  const seeded = () => (spam ? [...seedMessages(sessionNow), seedSpam(sessionNow)] : seedMessages(sessionNow));
  const seededMailboxes = () => [...clone(MAILBOXES), ...(spam ? [{ path: 'Junk', name: 'Junk', delimiter: '/', flags: ['\\HasNoChildren', '\\Junk'], specialUse: '\\Junk' }] : [])];
  let messages = seeded();
  let mailboxList = seededMailboxes();
  const accountMailboxAdds = new Map();
  // Vault-only folders an MBOX import made ("Import as a separate folder"), per
  // account, as the daemon lists them. Their messages sit in `messages` under
  // the folder's name, vault copy only.
  const localFolders = new Map();
  // MBOX uploads to the server (import mode 1), by job id: a short simulated
  // run of the daemon job, for this session only (never saved or restored).
  const uploads = new Map();
  let uploadSeq = 0;
  const folderMoves = new Map();
  let folderMoveSeq = 0;
  // Outlook / Thunderbird imports (src-daemon/src/mail_import_job.rs): one
  // sample message, a short simulated run.
  const mailImports = new Map();
  let mailImportSeq = 0;
  let settings = clone(initialSettings);
  let settingsVersion = 0;
  let backupRevision = 0;
  const backupRequests = {};
  const backupOutcomes = [];
  // As a finished run leaves it: server rows, and those the vault holds.
  const backupCoverage = () => Object.fromEntries(ACCOUNT_IDS.map(id => {
    const rows = messages.filter(row => row.accountId === id && row.serverPresent);
    const vault = rows.filter(row => row.vaultPresent).length;
    return [id, { emails: rows.length, vault, copied: externalBackupPath ? vault : null, complete: true, unique: uniqueOf(rows.length, vault) }];
  }));
  // No sample message is in two folders.
  const uniqueOf = (emails, vault) => ({ emails, vault, copied: externalBackupPath ? vault : null, checked: vault, entries: emails, entries_vault: vault, as_of: now() });
  const backupView = () => ({ coverage: backupCoverage(), accessIncarnation: 'demo-backup', owner: 'daemon', automaticOwner: 'daemon', ready: true, version: settingsVersion, revision: backupRevision, config: clone(settings['mailvault-settings']?.state || {}), queue: [], active: null, pendingAccess: [], requests: clone(backupRequests), lastOutcomes: clone(backupOutcomes), nextEligibleTimes: {} });
  const listeners = new Map();
  const journal = [];
  // Startup recovery fixtures are separate from the legacy write API.
  // The browser still has no native provider or persisted identity authority.
  let pendingOperation = clone(initialPendingOperation);
  let activeBulk = null;
  const bulkAdmissions = new Map();
  let bulkAttemptSeq = 0;
  const bulkPendingSnapshot = () => {
    const p = pendingOperation;
    if (!p) return null;
    if (typeof p !== 'object' || Array.isArray(p)) throw new Error('errors.bulkPendingInvalid');
    if ('schemaVersion' in p && p.schemaVersion !== 1) throw new Error('errors.bulkPendingVersion');
    if (typeof p.id !== 'string' || !p.id || !['archive', 'delete', 'archive_and_delete', 'archive_backup_delete', 'delete_everywhere'].includes(p.type)
      || !Array.isArray(p.totalUids) || !Array.isArray(p.completedUids) || typeof p.status !== 'string'
      ) throw new Error('errors.bulkPendingInvalid');
    if (p.schemaVersion === 1) {
      const intent = p.intent;
      const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
      const optionalString = value => value == null || typeof value === 'string';
      if (!object(intent) || intent.operation !== p.type || !object(intent.scope)
        || !optionalString(intent.scope.accountId) || !optionalString(intent.scope.mailbox)
        || (intent.scope.spans !== undefined && typeof intent.scope.spans !== 'boolean')
        || !Array.isArray(intent.scope.keys) || !Array.isArray(intent.groups) || !Array.isArray(intent.refused)
        || !Number.isInteger(intent.skippedLocal) || intent.skippedLocal < 0 || intent.skippedLocal >= 2 ** 64
        || intent.groups.some(group => !object(group) || typeof group.accountId !== 'string' || typeof group.mailbox !== 'string'
          || !Array.isArray(group.uids) || group.uids.some(uid => !Number.isInteger(uid) || uid < 0 || uid > 0xffffffff))) {
        throw new Error('errors.bulkPendingInvalid');
      }
      const keys = p.type === 'delete_everywhere' ? intent.scope.keys
        : intent.groups.flatMap(group => group.uids.map(uid => `${group.accountId}:${group.mailbox}:${uid}`));
      // JSON object property order does not change a frozen selection key.
      const canonicalKeys = values => JSON.stringify(values, (_key, value) => object(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
      if (canonicalKeys(keys) !== canonicalKeys(p.totalUids)) throw new Error('errors.bulkPendingInvalid');
    }
    if (['complete', 'cancelled'].includes(p.status)) return null;
    const completed = new Set(p.completedUids);
    const remaining = p.totalUids.filter(key => !completed.has(key)).length;
    return { id: p.id, type: p.type, status: 'awaitingResume', currentPhase: p.currentPhase || (['delete', 'delete_everywhere'].includes(p.type) ? 'delete' : 'archive'),
      total: p.totalUids.length, completed: p.totalUids.length - remaining, remaining,
      errors: p.errors ?? 0, skipped: p.skipped ?? 0, skippedLocal: p.skippedLocal ?? 0, result: p.result ?? null, lastError: p.lastError ?? null };
  };
  const allowLegacyPendingWrite = incoming => {
    if ((incoming && typeof incoming === 'object' && 'schemaVersion' in incoming) || activeBulk || (pendingOperation && typeof pendingOperation === 'object' && 'schemaVersion' in pendingOperation)) throw new Error('errors.bulkOwned');
  };
  let migrationState = null;
  let migratedCopies = [];
  const timeCapsules = new Map();
  const capsuleInitialized = new Set();
  let snapshotSeq = 0;
  let capsuleSeq = 0;
  let syncTicket = 0;
  const syncTickets = new Map();
  const refreshInstanceId = 'browser-demo-refresh';
  const refreshReceipts = new Map();
  const refreshIntents = new Map();
  let refreshContext = null;
  let refreshRevision = 0;
  // Wave 4 S5: the native download-ahead focus has no provider worker in the browser demo.
  const pipelineInstanceId = 'browser-demo-pipeline';
  let pipelineRevision = 0;
  let refreshLastTime = null;
  const snapshots = new Map();
  const insightsModels = new Map();
  const builtMimes = new Map();
  const draftRecords = new Map();
  const learning = new Map();
  const classificationOverrides = new Map();
  let externalBackupPath = null;
  const records = createDemoRecords({ emit: (...args) => emit(...args), now, rowsOf: id => messages.filter(row => row.accountId === id && row.serverPresent) });

  // Approximate isolated account capability; no native concurrency claim.
  const seedAccountList = () => ACCOUNTS.map(({ password, oauth2AccessToken, oauth2RefreshToken, ...rest }) => clone(rest));
  let accountList = seedAccountList();
  let accountsVersion = 1;

  const emit = (event, payload) => { for (const callback of listeners.get(event) || []) callback({ event, payload }); };

  // The daemon job's progress payload (src-daemon/src/mbox_upload_job.rs
  // `progress`), over a three-step run of one sample message.
  const UPLOAD_BYTES = 2048;
  const UPLOAD_STEPS = 3;
  const UPLOAD_STEP_MS = 700;
  const uploadView = job => {
    const live = job.state === 'running' || job.state === 'paused';
    return {
      mode: 'server', jobId: job.jobId, accountId: job.accountId, fileName: 'mailvault-demo.mbox',
      active: live, state: job.state, total: live ? 0 : job.uploaded, completed: job.uploaded,
      bytesDone: Math.round((job.step / UPLOAD_STEPS) * UPLOAD_BYTES), bytesTotal: UPLOAD_BYTES,
      uploadedCount: job.uploaded, skippedCount: 0, failedCount: 0,
      paused: job.state === 'paused', throttled: false, holdReason: null, needsSignIn: false,
      etaSeconds: job.state === 'running' && job.step ? Math.ceil(((UPLOAD_STEPS - job.step) * UPLOAD_STEP_MS) / 1000) : null,
    };
  };
  const uploadTick = job => {
    job.timer = setTimeout(() => {
      job.timer = null;
      job.step += 1;
      if (job.step < UPLOAD_STEPS) { emit('mbox-import-progress', uploadView(job)); uploadTick(job); return; }
      const uid = Math.max(0, ...messages.filter(row => row.accountId === job.accountId).map(row => row.uid)) + 1;
      messages.push(makeMessage({ accountId: job.accountId, mailbox: job.mailbox, uid, from: plain({ name: 'MBOX sample', address: 'imported@mailvault.demo' }), subject: 'Uploaded sample MBOX message', text: 'This fictional message demonstrates an MBOX upload to the server in the browser.', vault: true, server: true }, sessionNow));
      job.uploaded = 1;
      job.state = 'done';
      uploads.delete(job.jobId);
      emit('mbox-import-progress', { ...uploadView(job), foldersChanged: false });
      emit('demo:state', { type: 'import' });
    }, UPLOAD_STEP_MS);
  };
  const uploadJob = jobId => {
    const job = uploads.get(jobId);
    if (!job) throw new Error(`E_MBOX_UPLOAD_NOT_FOUND: ${jobId}`);
    return job;
  };
  const stopUpload = job => { clearTimeout(job.timer); job.timer = null; };
  const visible = (accountId, mailbox) => messages.filter(message => message.accountId === accountId && message.mailbox === mailbox && message.serverPresent);
  const local = (accountId, mailbox) => messages.filter(message => message.accountId === accountId && message.mailbox === mailbox && message.vaultPresent);
  const find = ({ accountId, mailbox, uid }) => messages.find(message => message.accountId === accountId && message.mailbox === mailbox && Number(message.uid) === Number(uid));
  const paramsAccountId = args => args.params?.accountId || args.accountId || null;
  const classify = row => /@newsletter\.example$/i.test(row.from?.address || '') || /digest|newsletter|weekly/i.test(row.subject)
    ? 'newsletter'
    : /invoice|statement|billing|payment/i.test(row.subject) ? 'transactional' : row.accountId === ACCOUNT_IDS[1] ? 'personal' : 'work';
  const classificationFor = row => {
    const override = classificationOverrides.get(row.messageId) || {};
    return { category: override.category || classify(row), action: override.action || (/invoice|statement|billing/i.test(row.subject) ? 'archive' : /digest|newsletter|weekly/i.test(row.subject) ? 'archive' : 'keep'), importance: override.importance || (row.flags.includes('\\Flagged') ? 'high' : 'normal') };
  };
  const mailboxPaths = (forAccount = null) => {
    const paths = [];
    const walk = nodes => (nodes || []).forEach(node => { paths.push(node.path); walk(node.children); });
    walk(mailboxList); return paths;
  };
  // Native LIST returns a flat path list. The renderer derives disclosure
  // children from those paths; returning the seed's nested children here
  // silently drops them in the real mailbox tree.
  const accountMailboxes = forAccount => {
    const flat = [];
    const walk = nodes => (nodes || []).forEach(node => {
      const { children, ...mailbox } = node;
      flat.push(mailbox);
      walk(children);
    });
    walk(mailboxList);
    return [...flat, ...(accountMailboxAdds.get(forAccount) || [])];
  };
  const unsupported = command => { throw new DemoUnsupportedError(command); };

  // Move folder (src-daemon/src/folder_move_job.rs): the plan from the folder
  // lists, then a one-step job that copies the subtree's server mail to the
  // picked parent and puts the original under Trash, or renames it in place
  // within one account. Its events have the daemon's `folder-move-progress` shape.
  const FOLDER_MOVE_STEP_MS = 700;
  const planFolderMove = p => {
    const refuse = refusal => ({ items: [], fastRename: null, refusal, cached: true });
    const root = p.sourcePath;
    const same = p.sourceAccountId === p.destAccountId;
    const dest = accountMailboxes(p.destAccountId);
    const tree = accountMailboxes(p.sourceAccountId).filter(box => box.path === root || box.path.startsWith(`${root}/`));
    if (String(root).toUpperCase() === 'INBOX' || tree.some(box => box.specialUse)) return refuse('E_FOLDER_MOVE_RESERVED');
    if (!tree.some(box => box.path === root)) return refuse('E_FOLDER_MOVE_NOT_FOUND');
    const parent = p.destPath || null;
    if (same && parent && (parent === root || parent.startsWith(`${root}/`))) return refuse('E_FOLDER_MOVE_INTO_ITSELF');
    if (parent && !dest.some(box => box.path === parent)) return refuse('E_FOLDER_MOVE_NOT_FOUND');
    const destRoot = parent ? `${parent}/${root.split('/').pop()}` : root.split('/').pop();
    if (same && destRoot === root) return refuse('E_FOLDER_MOVE_INTO_ITSELF');
    const items = tree.sort((a, b) => a.path.split('/').length - b.path.split('/').length)
      .map(box => ({ src: box.path, dest: `${destRoot}${box.path.slice(root.length)}`, container: !!box.noselect }));
    return { items, fastRename: same && !dest.some(box => box.path === destRoot) ? destRoot : null, refusal: null, cached: true };
  };
  const folderMoveView = (job, live) => ({
    jobId: job.jobId, sourceAccountId: job.src, destAccountId: job.dst, sourcePath: job.root, destPath: job.destPath,
    state: job.state, active: live, total: job.total, copied: job.copied, skipped: job.skipped, failed: 0, currentFolder: null,
    folders: job.plan.items.map(item => ({ src: item.src, dest: item.dest, phase: job.state === 'done' ? 'retired' : 'pending', total: 0, copied: 0, skipped: 0, failed: 0 })),
    retired: !!job.retiredTo, retiredTo: job.retiredTo, sourceKeptReason: job.state === 'cancelled' ? 'cancelled' : null,
    rateLimitedFor: null, error: null, foldersCreated: job.created,
  });
  const folderMoveJob = jobId => {
    const job = folderMoves.get(jobId);
    if (!job) throw new Error(`E_FOLDER_MOVE_NOT_FOUND: ${jobId}`);
    return job;
  };
  const stopFolderMove = job => { clearTimeout(job.timer); job.timer = null; };
  const finishFolderMove = job => {
    const { items, fastRename } = job.plan;
    if (fastRename) invoke('imap_rename_mailbox', { accountId: job.src, from: job.root, to: fastRename });
    else {
      let uid = Math.max(0, ...messages.filter(row => row.accountId === job.dst).map(row => Number(row.uid) || 0)) + 1;
      for (const item of items) {
        if (!accountMailboxes(job.dst).some(box => box.path === item.dest)) {
          accountMailboxAdds.set(job.dst, [...(accountMailboxAdds.get(job.dst) || []), { path: item.dest, name: item.dest.split('/').pop(), delimiter: '/', flags: [] }]);
          job.created += 1;
        }
        for (const row of visible(job.src, item.src)) {
          job.total += 1;
          if (messages.some(other => other.accountId === job.dst && other.mailbox === item.dest && other.messageId === row.messageId)) { job.skipped += 1; continue; }
          const copy = makeMessage({ accountId: job.dst, mailbox: item.dest, uid: uid++, from: clone(row.from), to: clone(row.to), cc: clone(row.cc), bcc: clone(row.bcc), subject: row.subject, text: row.text, htmlContent: row.html, vault: false, server: true, attachments: clone(row.attachments || []), threadId: row.threadId, inReplyTo: row.inReplyTo, references: clone(row.references || []), messageId: row.messageId }, sessionNow);
          Object.assign(copy, { date: row.date, internalDate: row.internalDate || row.date, flags: [...(row.flags || [])], rawSource: row.rawSource, rawSourceBase64: row.rawSourceBase64 });
          messages.push(copy);
          job.copied += 1;
        }
      }
      // The original under Trash, its leaf kept, " (2)" on a clash.
      const leaf = job.root.split('/').pop();
      const taken = new Set(accountMailboxes(job.src).map(box => box.path));
      let to = `Trash/${leaf}`;
      for (let n = 2; taken.has(to); n += 1) to = `Trash/${leaf} (${n})`;
      invoke('imap_rename_mailbox', { accountId: job.src, from: job.root, to });
      job.retiredTo = to;
    }
    job.state = 'done';
    folderMoves.delete(job.jobId);
    emit('folder-move-progress', folderMoveView(job, false));
    emit('demo:state', { type: 'folder-move' });
  };
  const runFolderMove = job => {
    job.state = 'running';
    emit('folder-move-progress', folderMoveView(job, true));
    job.timer = setTimeout(() => { job.timer = null; finishFolderMove(job); }, FOLDER_MOVE_STEP_MS);
  };
  const downloadBrowserFile = (filename, content, type) => {
    if (typeof window === 'undefined' || !window.document || typeof Blob === 'undefined') return;
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url; link.download = filename; link.rel = 'noopener';
    link.style.display = 'none';
    window.document.body?.appendChild(link);
    link.click();
    // Keep the object URL alive long enough for browser download managers to
    // consume it. Removing the anchor also avoids leaving hidden controls in
    // the visitor's document after repeated demo exports.
    setTimeout(() => { link.remove(); URL.revokeObjectURL(url); }, 1000);
  };
  const mimeAddressList = value => String(value || '').split(',').map(part => {
    const match = part.trim().match(/^(.*?)\s*<([^>]+)>$/);
    return plain({ name: (match ? match[1] : '').trim().replace(/^"|"$/g, ''), address: (match ? match[2] : part).trim() });
  }).filter(item => item.address);
  const parseMime = raw => {
    const value = String(raw || '');
    const headerValue = name => value.match(new RegExp(`^${name}:\\s*(.+)$`, 'mi'))?.[1]?.trim() || '';
    const separator = value.match(/\r?\n\r?\n/);
    let body = separator ? value.slice((separator.index || 0) + separator[0].length) : '';
    const htmlHeader = headerValue('X-MailVault-Demo-HTML');
    const attachmentsHeader = headerValue('X-MailVault-Demo-Attachments');
    let htmlBody = null;
    let attachmentList = [];
    try { htmlBody = htmlHeader ? decodeURIComponent(escape(atob(htmlHeader))) : null; } catch { htmlBody = null; }
    try {
      attachmentList = attachmentsHeader
        ? JSON.parse(decodeURIComponent(escape(atob(attachmentsHeader)))).map(item => ({ ...item, content: item.content || item.contentBase64 || null }))
        : [];
    } catch { attachmentList = []; }
    const contentType = headerValue('Content-Type');
    const boundary = contentType.match(/boundary="?([^";]+)"?/i)?.[1];
    if (boundary) {
      const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const plainPart = body.match(new RegExp(`Content-Type:\\s*text/plain[^\\r\\n]*\\r?\\n(?:Content-Transfer-Encoding:[^\\r\\n]*\\r?\\n)?\\r?\\n([\\s\\S]*?)\\r?\\n--${escapedBoundary}`, 'i'));
      const htmlPart = body.match(new RegExp(`Content-Type:\\s*text/html[^\\r\\n]*\\r?\\n(?:Content-Transfer-Encoding:[^\\r\\n]*\\r?\\n)?\\r?\\n([\\s\\S]*?)\\r?\\n--${escapedBoundary}`, 'i'));
      if (plainPart) body = plainPart[1];
      if (htmlPart) htmlBody = htmlPart[1];
    }
    return { from: mimeAddressList(headerValue('From'))[0] || plain({ name: 'Demo sender', address: 'demo@mailvault.demo' }), to: mimeAddressList(headerValue('To')), cc: mimeAddressList(headerValue('Cc')), bcc: mimeAddressList(headerValue('Bcc')), subject: headerValue('Subject') || '(No subject)', date: headerValue('Date'), messageId: headerValue('Message-ID'), text: body, html: htmlBody, attachments: attachmentList };
  };
  const buildMime = (accountId, email, messageId) => {
    const sender = ACCOUNTS.find(item => item.id === accountId) || ACCOUNTS[0];
    const id = messageId || `<demo-compose-${Date.now()}-${Math.random().toString(36).slice(2)}@mailvault.demo>`;
    const htmlValue = email.html || html(email.text || '');
    const raw = [
      `From: ${sender.email}`, `To: ${email.to || ''}`, ...(email.cc ? [`Cc: ${email.cc}`] : []), ...(email.bcc ? [`Bcc: ${email.bcc}`] : []),
      `Subject: ${email.subject || ''}`, `Date: ${new Date().toISOString()}`, `Message-ID: ${id}`,
      ...(email.inReplyTo ? [`In-Reply-To: ${email.inReplyTo}`] : []), ...(email.references ? [`References: ${email.references}`] : []),
      `X-MailVault-Demo-HTML: ${btoa(unescape(encodeURIComponent(htmlValue)))}`,
      ...(email.attachments?.length ? [`X-MailVault-Demo-Attachments: ${btoa(unescape(encodeURIComponent(JSON.stringify(email.attachments))))}`] : []),
      'Content-Type: text/plain; charset=UTF-8', '', email.text || '',
    ].join('\r\n');
    return { rawBase64: btoa(unescape(encodeURIComponent(raw))), messageId: id, rawSize: raw.length };
  };

  // Browser simulation of the observable draft contract. No native hashes or
  // receipt proof are fabricated; exportState is the existing browser store.
  const draftView = (record, disposition = 'unchanged') => {
    const current = record.current;
    return { draftId: record.draftId, revision: record.revision, disposition, current: clone(current), pending: null,
      cleanup: 'complete', cleanupIdentities: [], discarded: record.discarded, simulated: true,
      ...(current ? { ...current.identity, entry: clone(current.entry) } : {}) };
  };
  const draftEligible = row => row?.vaultPresent && row._origin === 'local_draft' && row.vaultFlags?.includes('archived') && row.vaultFlags?.includes('draft') && row.mailbox !== 'Scheduled';
  const draftOwner = identity => [...draftRecords.values()].find(record => record.current && key(record.current.identity.accountId, record.current.identity.mailbox, record.current.identity.uid) === key(identity.accountId, identity.mailbox, identity.uid));
  const adoptDraft = (identity, draftId = globalThis.crypto.randomUUID()) => {
    const owned = draftOwner(identity);
    if (owned) return owned;
    const row = find(identity);
    if (!draftEligible(row)) throw new Error('Draft identity is not editable');
    const entry = { ...header(row), source: 'local_draft', message_id: row.messageId, in_reply_to: row.inReplyTo, references: row.references.join(' '), flags: ['archived', 'seen', 'draft'] };
    const record = { draftId, revision: 0, discarded: false, current: { identity: { accountId: row.accountId, mailbox: row.mailbox, uid: row.uid, messageId: row.messageId }, entry } };
    draftRecords.set(draftId, record);
    return record;
  };
  const draftRpc = (method, p) => {
    if (method === 'drafts.save') {
      const fields = ['to', 'cc', 'bcc', 'subject', 'html', 'text', 'inReplyTo', 'references'];
      if (!p.draftId || !Number.isSafeInteger(p.revision) || p.revision < 1 || !ACCOUNTS.some(a => a.id === p.accountId)
        || typeof p.fromAddress !== 'string' || typeof p.displayName !== 'string' || typeof p.snippet !== 'string'
        || fields.some(field => typeof p.snapshot?.[field] !== 'string') || !Array.isArray(p.snapshot?.attachments)) throw new Error('Complete draft required');
      let record = draftRecords.get(p.draftId);
      if (p.snapshot.attachments.some(attachment => attachment.kept)) {
        const held = record?.current && find(record.current.identity)?.attachments;
        p = { ...p, snapshot: { ...p.snapshot, attachments: p.snapshot.attachments.map(({ kept, ...attachment }) => {
          if (!kept) return attachment;
          const content = record?.revision === kept.revision ? held?.[kept.index]?.content : null;
          if (content?.length !== kept.length) throw new Error('Draft attachment base changed');
          return { ...attachment, content };
        }) } };
      }
      if (p.snapshot.keptPictures) {
        const { keptPictures, ...snapshot } = p.snapshot;
        const held = shortenPictures((record?.current && find(record.current.identity)?.html) || '');
        if (keptPictures.some(name => !held.includes(name))) throw new Error('Draft picture base changed');
        p = { ...p, snapshot: { ...snapshot, html: restorePictures(snapshot.html) } };
      }
      if (!record && p.previousIdentity) {
        record = adoptDraft(p.previousIdentity, p.draftId);
        if (record.draftId !== p.draftId) throw new Error('Draft identity already managed');
      }
      if (record?.discarded) throw new Error('Draft discarded');
      const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
      const fingerprint = canonical({ accountId: p.accountId, fromAddress: p.fromAddress, displayName: p.displayName, snapshot: p.snapshot, snippet: p.snippet });
      if (record && p.revision < record.revision) return draftView(record, 'superseded');
      if (record && p.revision === record.revision) {
        if (record.fingerprint !== fingerprint) throw new Error('Draft revision conflict');
        return draftView(record);
      }
      const attachments = p.snapshot.attachments.map(attachment => {
        if (typeof attachment.filename !== 'string' || typeof attachment.contentType !== 'string' || (attachment.encoding && attachment.encoding !== 'base64')) throw new Error('Invalid draft attachment');
        const source = attachment.source && find(attachment.source);
        const content = attachment.content ?? (source?.vaultPresent ? source.attachments?.[attachment.source.attachmentIndex]?.content : undefined);
        if (typeof content !== 'string') throw new Error('Draft attachment unavailable');
        return { filename: attachment.filename, contentType: attachment.contentType, content, ...(attachment.cid ? { contentId: attachment.cid } : {}) };
      });
      const mailbox = record?.current?.identity.accountId === p.accountId ? record.current.identity.mailbox : (accountMailboxes(p.accountId).find(box => box.specialUse === '\\Drafts')?.path || 'Drafts');
      let uid = Math.max(Math.floor(Date.now() / 1000), ...messages.map(row => row.uid + 1));
      while (find({ accountId: p.accountId, mailbox, uid })) uid += 1;
      const row = makeMessage({ accountId: p.accountId, mailbox, uid, from: { address: p.fromAddress, name: p.displayName }, to: mimeAddressList(p.snapshot.to), cc: mimeAddressList(p.snapshot.cc), bcc: mimeAddressList(p.snapshot.bcc), subject: p.snapshot.subject, text: p.snapshot.text, htmlContent: p.snapshot.html, inReplyTo: p.snapshot.inReplyTo, references: p.snapshot.references.split(/\s+/).filter(Boolean), vault: true, server: false }, sessionNow);
      row.html = p.snapshot.html; row.attachments = attachments; row.hasAttachments = attachments.length > 0;
      row._origin = 'local_draft'; row.vaultFlags = ['archived', 'seen', 'draft']; row.flags = ['archived', 'seen', 'draft'];
      const entry = { uid, from: row.from, to: row.to, subject: row.subject, date: row.date, message_id: row.messageId, in_reply_to: p.snapshot.inReplyTo || null, references: p.snapshot.references || null, snippet: p.snippet.slice(0, 200), has_attachments: !!attachments.length, flags: [...row.vaultFlags], source: 'local_draft', draftId: p.draftId, revision: p.revision };
      if (record?.current) { const previous = find(record.current.identity); if (previous) previous.vaultPresent = false; }
      messages.push(row);
      record = { draftId: p.draftId, revision: p.revision, fingerprint, discarded: false, current: { identity: { accountId: p.accountId, mailbox, uid, messageId: row.messageId }, entry } };
      draftRecords.set(p.draftId, record); emit('demo:state', { type: 'draft-save' });
      return draftView(record, 'saved');
    }
    if (method === 'drafts.discard') {
      if (!p.draftId) throw new Error('Draft identity required');
      const conditional = Object.hasOwn(p, 'throughRevision');
      if (conditional && (!Number.isSafeInteger(p.throughRevision) || p.throughRevision < 0)) throw new Error('Invalid draft cleanup revision');
      const record = draftRecords.get(p.draftId) || { draftId: p.draftId, revision: 0, current: null };
      if (conditional && !record.discarded && record.revision > p.throughRevision) return {
        ...draftView(record), skipped: true, reason: 'newer_revision', newerRevision: record.revision, throughRevision: p.throughRevision,
      };
      if (record.current) { const row = find(record.current.identity); if (row) row.vaultPresent = false; }
      record.current = null; record.discarded = true; draftRecords.set(p.draftId, record);
      emit('demo:state', { type: 'draft-discard' });
      return { draftId: p.draftId, discarded: true, cleanup: 'complete', cleanupIdentities: [], simulated: true, ...(conditional ? { throughRevision: p.throughRevision } : {}) };
    }
    if (p.includeContent && !p.draftId && !p.identity) throw new Error('Select one draft');
    const record = p.draftId ? draftRecords.get(p.draftId) : p.identity ? (p.includeContent ? adoptDraft(p.identity) : draftOwner(p.identity)) : null;
    if (p.draftId || p.identity) {
      if (!record) return { drafts: [], managed: [], missingBody: true };
      const view = draftView(record);
      if (record.discarded) return { drafts: [], managed: [view], terminal: true };
      const row = find(record.current.identity);
      if (p.identity && key(p.identity.accountId, p.identity.mailbox, p.identity.uid) !== key(row?.accountId, row?.mailbox, row?.uid)) throw new Error('Draft identity mismatch');
      if (!row?.vaultPresent) return { drafts: [], managed: [view], missingBody: true };
      return { drafts: [{ ...view, ...(p.includeContent ? { eml: clone(row) } : {}) }], managed: [view], missingBody: false };
    }
    const managed = [...draftRecords.values()].map(record => draftView(record));
    const legacy = messages.filter(row => draftEligible(row) && !draftOwner(row)).map(row => ({ accountId: row.accountId, mailbox: row.mailbox, uid: row.uid, entry: { ...header(row), source: 'local_draft' }, draftId: null, revision: 0, legacy: true, disposition: 'unadopted' }));
    return { drafts: [...managed.filter(view => !view.discarded && view.current), ...legacy].filter(view => !p.accountId || view.accountId === p.accountId), managed: managed.filter(view => !p.accountId || view.accountId === p.accountId), simulated: true };
  };

  const exportState = () => ({
    schemaVersion: 1,
    seedVersion: 'demo-300-v1',
    messages: messages.map(serializeMessage),
    drafts: [...draftRecords.entries()].map(([id, record]) => [id, clone(record)]),
    mailboxList: clone(mailboxList),
    accountMailboxAdds: [...accountMailboxAdds.entries()].map(([id, rows]) => [id, clone(rows)]),
    localFolders: [...localFolders.entries()].map(([id, rows]) => [id, clone(rows)]),
    settings: clone(settings),
    journal: clone(journal),
    migrationState: clone(migrationState),
    timeCapsules: [...timeCapsules.entries()].map(([id, value]) => [id, clone(value)]),
    capsuleInitialized: [...capsuleInitialized],
    snapshotSeq,
    capsuleSeq,
    snapshots: [...snapshots.entries()].map(([id, rows]) => [id, rows.map(serializeMessage)]),
    learning: [...learning.entries()].map(([id, value]) => [id, clone(value)]),
    classificationOverrides: [...classificationOverrides.entries()].map(([id, value]) => [id, clone(value)]),
    externalBackupPath,
    accountList: clone(accountList),
  });

  const restoreState = stored => {
    if (!stored || stored.schemaVersion !== 1 || stored.seedVersion !== 'demo-300-v1' || !Array.isArray(stored.messages)) {
      throw new Error('Incompatible demo workspace');
    }
    const restoredMessages = stored.messages.map(reviveMessage);
    // A row with neither copy is a durable tombstone: it records a permanent
    // server delete so a later mailbox refresh cannot resurrect the message.
    if (!restoredMessages.length) {
      throw new Error('Invalid demo workspace messages');
    }
    messages = restoredMessages;
    draftRecords.clear();
    for (const [id, record] of stored.drafts || []) draftRecords.set(id, clone(record));
    mailboxList = Array.isArray(stored.mailboxList) ? clone(stored.mailboxList) : clone(MAILBOXES);
    accountMailboxAdds.clear();
    for (const [id, rows] of stored.accountMailboxAdds || []) {
      if (ACCOUNT_IDS.includes(id) && Array.isArray(rows)) accountMailboxAdds.set(id, clone(rows));
    }
    localFolders.clear();
    for (const [id, rows] of stored.localFolders || []) {
      if (ACCOUNT_IDS.includes(id) && Array.isArray(rows)) localFolders.set(id, clone(rows));
    }
    settings = stored.settings && typeof stored.settings === 'object' ? clone(stored.settings) : clone(initialSettings);
    journal.length = 0;
    if (Array.isArray(stored.journal)) journal.push(...clone(stored.journal));
    migrationState = stored.migrationState ? clone(stored.migrationState) : null;
    timeCapsules.clear();
    for (const [id, value] of stored.timeCapsules || []) timeCapsules.set(id, clone(value));
    capsuleInitialized.clear();
    for (const id of stored.capsuleInitialized || []) capsuleInitialized.add(id);
    snapshots.clear();
    for (const [id, rows] of stored.snapshots || []) snapshots.set(id, (rows || []).map(reviveMessage));
    learning.clear();
    for (const [id, value] of stored.learning || []) learning.set(id, clone(value));
    classificationOverrides.clear();
    for (const [id, value] of stored.classificationOverrides || []) classificationOverrides.set(id, clone(value));
    accountList = Array.isArray(stored.accountList) ? clone(stored.accountList) : seedAccountList();
    snapshotSeq = Number.isFinite(stored.snapshotSeq) ? stored.snapshotSeq : 0;
    capsuleSeq = Number.isFinite(stored.capsuleSeq) ? stored.capsuleSeq : 0;
    externalBackupPath = typeof stored.externalBackupPath === 'string' ? stored.externalBackupPath : null;
    // Sync tickets, MIME staging, listeners and pending operations are all
    // intentionally session-only. A reload must never send or resume work.
    pendingOperation = null;
    activeBulk = null;
    bulkAdmissions.clear();
    syncTickets.clear();
    syncTicket = 0;
    refreshReceipts.clear();
    refreshIntents.clear();
    refreshContext = null;
    refreshRevision = 0;
    refreshLastTime = null;
    builtMimes.clear();
    emit('demo:state', { type: 'restored' });
  };

  const invoke = async (command, args = {}) => {
    const accountId = args.accountId || args.account?.id;
    const mailbox = args.mailbox || 'INBOX';
    switch (command) {
      case 'read_settings_json': return JSON.stringify(settings);
      case 'write_settings_json': settings = JSON.parse(args.data || '{}'); settingsVersion += 1; emit('demo:state', { type: 'settings' }); return null;
      case 'get_app_data_dir': return '/demo/app-data';
      case 'get_credentials': return { status: 'granted', credentials: Object.fromEntries(ACCOUNTS.map(item => [item.id, JSON.stringify(item)])) };
      case 'demo_emit_event': emit(args.event, args.payload); return null;
      case 'daemon_channel_notify': {
        if (args.method === 'sync.owner') {
          const owner = args.params || {};
          emit('sync-owner', { instanceId: refreshInstanceId,
            launchId: owner.launchId, revision: owner.revision,
            accepted: !!owner.launchId && Number.isSafeInteger(owner.revision),
            ownerGeneration: owner.revision });
        }
        return null;
      }
      case 'daemon_rpc': {
        const method = args.method;
        if (['drafts.save', 'drafts.list', 'drafts.discard'].includes(method)) return draftRpc(method, args.params || {});
        // Daemon-owned commands (search index, vault rows/search — spec
        // 2026-09-14 §5) keep their Tauri names, not a dotted daemon method.
        if (method && !method.includes('.')) return invoke(method, args.params || {});
        if (method?.startsWith('accounts.') || method?.startsWith('credentials.')) return invoke(method, args.params || {});
        // DAEMON_OWNED dotted names answered by their own cases below: the
        // delete queue and the undo of a delete arrive here as `daemon_rpc`.
        if (method === 'messages.restore' || method?.startsWith('delete_queue.') || method?.startsWith('folder_move.')) return invoke(method, args.params || {});
        if (method === 'fonts.installed') return { families: ['Avenir Next', 'Futura', 'Georgia', 'Helvetica Neue', 'Verdana'] };
        if (method === 'daemon.heartbeat') return { alive: true, version: 'browser-demo', uptime_secs: 0, online: true, simulated: true };
        if (method === 'daemon.status') return { version: 'browser-demo', uptime_secs: 0, data_dir: 'in-memory browser session', simulated: true };
        if (method === 'counts.unread') {
          const p = args.params || {};
          const counts = { ...(p.baseline || {}) };
          let wrote = false;
          let recountSource = null;
          const countRows = (accountId, cache, projection = p.projection || {}) => {
            if (!Array.isArray(cache?.emails) || cache.totalEmails > cache.emails.length) return null;
            const due = (projection.followUps || []).filter(r => r.accountId === accountId && r.state === 'due'
              && r.sentMailbox && Number.isInteger(r.sentUid) && !r.seen).length;
            return cache.emails.filter(row => !row.flags?.includes('\\Seen') && !row.flags?.includes('\\Deleted')).length + due;
          };
          if (p.op === 'recountRows' || p.op === 'recountCache') {
            const cache = p.op === 'recountRows' ? p.cache : p.preferredRows || {
              emails: messages.filter(row => row.accountId === p.accountId && row.mailbox === 'INBOX'
                && (row.serverPresent || row.vaultPresent)),
            };
            const count = countRows(p.accountId, cache);
            if (p.op === 'recountCache') recountSource = count !== null ? 'complete'
              : p.arrivalCount > 0 ? 'arrivalFallback' : 'none';
            if (count !== null) { counts[p.accountId] = count; wrote = true; }
            else if (p.arrivalCount > 0) { counts[p.accountId] = (counts[p.accountId] || 0) + p.arrivalCount; wrote = true; }
          } else if (p.op === 'shift') {
            for (const entry of p.entries || []) {
              if (entry.mailbox !== 'INBOX' || !entry.accountId || p.mode === 'unreadOnly' && entry.row?.flags?.includes('\\Seen')) continue;
              counts[entry.accountId] = Math.max(0, (counts[entry.accountId] || 0) + p.sign);
              wrote = true;
            }
          } else if (p.op === 'followUps') {
            const due = rows => (rows || []).filter(r => r.state === 'due' && r.sentMailbox && Number.isInteger(r.sentUid) && !r.seen);
            const known = new Set((p.before || []).map(r => r.id));
            const before = due([...(p.before || []), ...(p.after || []).filter(r => !known.has(r.id) && r.announced)]);
            const after = due(p.after);
            for (const id of new Set([...before, ...after].map(r => r.accountId))) {
              const delta = after.filter(r => r.accountId === id).length - before.filter(r => r.accountId === id).length;
              if (delta) { counts[id] = Math.max(0, (counts[id] || 0) + delta); wrote = true; }
            }
          } else if (p.op === 'merge') {
            if (p.kind === 'arrivals') { counts[p.accountId] = (counts[p.accountId] || 0) + p.count; wrote = true; }
            if (p.kind === 'forget') { delete counts[p.accountId]; wrote = true; }
            if (p.kind === 'recounts') {
              wrote = true;
              for (const observation of p.observations || []) {
                const count = countRows(observation.accountId, observation.cache, observation.projection);
                if (count !== null) counts[observation.accountId] = count;
              }
            }
          }
          const view = p.presentation || {};
          const order = new Map((view.accountOrder || []).map((id, index) => [id, index]));
          const rows = (view.accounts || []).map((account, index) => ({ account, index }))
            .sort((a, b) => (order.get(a.account.id) ?? Infinity) - (order.get(b.account.id) ?? Infinity) || a.index - b.index)
            .filter(({ account }) => !view.hiddenAccounts?.[account.id])
            .map(({ account }) => ({ id: account.id, label: view.displayNames?.[account.id] || account.name || account.email || '',
              unread: counts[account.id] || 0 }));
          return { counts, rows, total: rows.reduce((sum, row) => sum + row.unread, 0), wrote,
            ...(recountSource ? { recountSource } : {}) };
        }
        // Insights: the daemon's insights.build / aggregate / messages
        // (handlers/insights_aggregate.rs), as a small stand-in over the
        // demo rows: one event per row, no cross-copy grouping.
        if (method?.startsWith('insights.')) {
          const p = args.params || {};
          if (method === 'insights.release') { insightsModels.delete(p.buildId); return { ok: true }; }
          if (method === 'insights.build') {
            const rows = messages.filter(row => (p.accountIds || []).includes(row.accountId) && !['Drafts', 'Trash', 'Junk', 'Spam'].includes(row.mailbox));
            const coverage = { status: 'ready', updatedAt: new Date().toISOString(), folders: [], warnings: { unknownDates: 0, fallbackDates: 0, uncertainIdentity: 0, unreadableFiles: 0 }, errors: [] };
            insightsModels.set(p.buildId, { rows, coverage });
            setTimeout(() => {
              emit('insights-build-progress', { buildId: p.buildId, loaded: rows.length, total: rows.length, coverage });
              emit('insights-build-progress', { buildId: p.buildId, finished: true, ok: true, loaded: rows.length, coverage });
            }, 0);
            return { ok: true, buildId: p.buildId };
          }
          const model = insightsModels.get(p.buildId);
          if (!model) return { ok: false, error: { code: 'modelExpired', message: 'modelExpired' } };
          if (method === 'insights.status') return { ok: true, state: 'ready', loaded: model.rows.length, coverage: model.coverage };
          const q = p.query || {};
          const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
          const day = at => new Intl.DateTimeFormat('en-CA', { timeZone: q.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
          const events = model.rows.map(row => {
            const direction = row.mailbox === 'Sent' ? 'sent' : 'received';
            const people = (direction === 'sent' ? row.to || [] : [row.from]).filter(person => person?.address);
            return { key: `${row.accountId}:${row.mailbox}:${row.uid}:${direction}`, row, direction, at: new Date(row.date).toISOString(), date: day(row.date), people };
          }).filter(e => e.date >= q.startDate && e.date <= q.endDate && (q.direction === 'both' || e.direction === q.direction)
            && (!q.senderAddress || e.people.some(person => person.address.toLowerCase() === q.senderAddress)));
          if (method === 'insights.messages') {
            const sel = p.selection || {};
            const picked = events.filter(e => (!sel.startDate || e.date >= sel.startDate) && (!sel.endDate || e.date <= sel.endDate)
              && (!sel.senderAddress || e.people.some(person => person.address.toLowerCase() === sel.senderAddress)) && (!sel.messageKey || e.key === sel.messageKey));
            return { ok: true, messages: picked.sort((a, b) => order(b.at, a.at)).map(e => ({ key: e.key, copies: [insightsCopy(e.row)], subject: e.row.subject || '', from: e.row.from || null, eventAt: e.at })) };
          }
          const days = new Map(), senders = new Map();
          for (let d = new Date(`${q.startDate}T12:00:00Z`); d.toISOString().slice(0, 10) <= q.endDate; d.setUTCDate(d.getUTCDate() + 1)) days.set(d.toISOString().slice(0, 10), { date: d.toISOString().slice(0, 10), sent: 0, received: 0, value: 0 });
          for (const e of events) {
            const cell = days.get(e.date); cell[e.direction] += 1; cell.value += 1;
            for (const person of e.people) {
              const address = person.address.toLowerCase();
              const s = senders.get(address) || { address, name: person.name || address, count: 0, sent: 0, received: 0, lastAt: null, automationEvidence: [], buckets: new Map() };
              s.count += 1; s[e.direction] += 1; if (!s.lastAt || e.at > s.lastAt) s.lastAt = e.at;
              const bucket = s.buckets.get(e.date) || { startDate: e.date, endDate: e.date, sent: 0, received: 0, keys: [], events: [] };
              bucket[e.direction] += 1; bucket.keys.push(e.key); bucket.events.push({ key: e.key, at: e.at, direction: e.direction });
              s.buckets.set(e.date, bucket); senders.set(address, s);
            }
          }
          const list = [...senders.values()].sort((a, b) => (q.senderSort === 'name' ? order(a.name.toLowerCase(), b.name.toLowerCase()) : ['count', 'volume'].includes(q.senderSort) ? b.count - a.count : 0) || order(b.lastAt || '', a.lastAt || ''));
          const sent = events.filter(e => e.direction === 'sent').length;
          return { ok: true, result: { totals: { sent, received: events.length - sent, both: events.length },
            senders: list.map(({ buckets, ...s }) => s), days: [...days.values()],
            lanes: list.map(s => ({ address: s.address, name: s.name, lastAt: s.lastAt, buckets: [...s.buckets.values()].sort((a, b) => order(a.startDate, b.startDate)) })),
            unknownDateCount: 0, fallbackDateCount: 0, uncertainIdentityCount: 0 } };
        }
        if (method === 'contacts_index.get') {
          const ids = Array.isArray(args.params?.accountIds) && args.params.accountIds.length ? args.params.accountIds : ACCOUNT_IDS;
          return Object.fromEntries(ids.map(id => {
            const counts = new Map();
            messages.filter(row => row.accountId === id && (row.serverPresent || row.vaultPresent)).forEach(row => {
              for (const contact of [row.from, ...(row.to || []), ...(row.cc || [])]) {
                if (!contact?.address) continue;
                const current = counts.get(contact.address) || { address: contact.address, name: contact.name || '', lastSeen: Date.parse(row.date) || sessionNow, count: 0 };
                current.count += 1; current.lastSeen = Math.max(current.lastSeen, Date.parse(row.date) || sessionNow); if (!current.name && contact.name) current.name = contact.name;
                counts.set(contact.address, current);
              }
            });
            return [id, [...counts.values()].sort((a, b) => b.count - a.count)];
          }));
        }
        // The compose pickers and the privacy dictionary, over the snapshot above.
        if (method?.startsWith('people.contacts.')) {
          const p = args.params || {};
          const ids = Array.isArray(p.accountIds) && p.accountIds.length ? p.accountIds : ACCOUNT_IDS;
          const snap = await invoke('daemon_rpc', { method: 'contacts_index.get', params: { accountIds: ids } });
          if (method === 'people.contacts.names') return [...new Set(ids.flatMap(id => (snap[id] || []).map(e => e.name).filter(Boolean)))].sort();
          const own = new Set((p.ownAddresses || []).map(a => String(a).toLowerCase()));
          const merged = new Map();
          for (const id of ids) {
            for (const e of snap[id] || []) {
              const address = e.address.toLowerCase();
              if (own.has(address)) continue;
              const c = merged.get(address) || { address, name: '', count: 0, lastSeen: 0, accountIds: [] };
              if (e.name && (!c.name || e.lastSeen >= c.lastSeen)) c.name = e.name;
              c.count += e.count; c.lastSeen = Math.max(c.lastSeen, e.lastSeen); c.accountIds.push(id);
              merged.set(address, c);
            }
          }
          const recent = (a, b) => b.lastSeen - a.lastSeen;
          if (method === 'people.contacts.top') {
            const list = [...merged.values()].filter(c => !p.accountId || c.accountIds.includes(p.accountId));
            const n = p.limit || 50;
            return { latest: [...list].sort(recent).slice(0, n), popular: [...list].sort((a, b) => b.count - a.count || recent(a, b)).slice(0, n) };
          }
          if (method === 'people.contacts.search') {
            const q = String(p.query || '').trim().toLowerCase();
            const tier = c => (p.boostAccountId && c.accountIds.includes(p.boostAccountId) ? 0 : 1);
            return q ? [...merged.values()].filter(c => c.address.startsWith(q) || c.name.toLowerCase().includes(q)).sort((a, b) => tier(a) - tier(b) || recent(a, b)).slice(0, p.limit || 8) : [];
          }
        }
        // The demo has no native cache identity or provider STATUS session.
        // Its observation routes answer conservatively and leave counts alone.
        if (method === 'sync.probe') {
          const op = args.params?.op;
          if (op === 'check') return { unchanged: false, reason: 'probe-failed' };
          if (op === 'mark') return { marked: false };
          if (op === 'invalidate') return { invalidated: true };
          throw new DemoUnsupportedError(`sync.probe:${op}`);
        }
        if (method === 'folders.status') {
          const op = args.params?.op;
          if (op === 'refresh') return null;
          if (op === 'invalidate') return { invalidated: true };
          throw new DemoUnsupportedError(`folders.status:${op}`);
        }
        if (method === 'folders.activity') {
          const { accountId: owner, mailboxes = [] } = args.params || {};
          const newest = path => Math.max(...visible(owner, path).map(message => Date.parse(message.date)));
          return { activity: Object.fromEntries(mailboxes.map(({ path }) => [path, newest(path)]).filter(([, ms]) => Number.isFinite(ms))) };
        }
        // The demo's folder list is stamped at session start, as its
        // `load_mailbox_cache` has it: fresh unless a Refresh forces it.
        if (method === 'mailboxes.load') {
          const p = args.params || {};
          return { mailboxes: clone(accountMailboxes(p.accountId)), fetchedAt: sessionNow, source: p.force ? 'server' : 'cache', suspectEmpty: false, changed: false };
        }
        // The browser demo has no native provider worker. Keep the protocol
        // observable, with a settled unavailable receipt and no fake mail.
        if (method === 'sync.context') {
          const context = args.params || {};
          if (!context.launchId || !Number.isSafeInteger(context.revision) || context.revision < 0
            || !['start', 'resume'].includes(context.phase) || !('view' in context)) {
            throw new DemoUnsupportedError('sync.context:invalid');
          }
          if (context.revision < refreshRevision) {
            return { instanceId: refreshInstanceId, accepted: false, revision: refreshRevision };
          }
          if (context.revision === refreshRevision && refreshContext
            && JSON.stringify(context) !== JSON.stringify(refreshContext)) {
            throw new DemoUnsupportedError('sync.context:conflict');
          }
          refreshRevision = context.revision;
          refreshContext = clone(context);
          return { instanceId: refreshInstanceId, accepted: true, revision: refreshRevision };
        }
        if (method === 'sync.refresh') {
          const intent = args.params || {};
          if (!intent.requestId || !['manual', 'scheduled', 'launch'].includes(intent.reason)) {
            throw new DemoUnsupportedError('sync.refresh:invalid');
          }
          const normalized = { requestId: intent.requestId,
            accountId: intent.accountId ?? null, mailbox: intent.mailbox ?? null,
            reason: intent.reason };
          const previous = refreshReceipts.get(intent.requestId);
          if (previous) {
            if (JSON.stringify(refreshIntents.get(intent.requestId)) !== JSON.stringify(normalized)) {
              throw new DemoUnsupportedError('sync.refresh:conflict');
            }
            return { instanceId: refreshInstanceId, receipt: clone(previous) };
          }
          const completedAt = now();
          const receipt = { requestId: intent.requestId, status: 'failed', accountResults: [],
            errorKey: 'errors.syncUnavailable', completedAt };
          refreshReceipts.set(intent.requestId, receipt);
          refreshIntents.set(intent.requestId, normalized);
          while (refreshReceipts.size > 64) {
            const oldest = refreshReceipts.keys().next().value;
            refreshReceipts.delete(oldest);
            refreshIntents.delete(oldest);
          }
          refreshLastTime = completedAt;
          return { instanceId: refreshInstanceId, receipt: clone(receipt) };
        }
        if (method === 'sync.refresh_status') {
          const requestId = args.params?.requestId;
          const receipts = requestId
            ? [refreshReceipts.get(requestId)].filter(Boolean)
            : [...refreshReceipts.values()].slice(-64);
          return { instanceId: refreshInstanceId, lastRefreshTime: refreshLastTime,
            automaticEnabled: !!refreshContext, contextRevision: refreshRevision,
            receipts: clone(receipts), ...(requestId ? { found: receipts.length > 0 } : {}) };
        }
        if (method === 'pipeline.focus') {
          const input = args.params || {};
          if (!Number.isSafeInteger(input.revision) || input.revision < 0 || typeof input.online !== 'boolean'
            || !('focus' in input)) throw new DemoUnsupportedError('pipeline.focus:invalid');
          if (input.revision < pipelineRevision) return { revision: pipelineRevision, accepted: false };
          pipelineRevision = input.revision;
          return { revision: pipelineRevision, accepted: true };
        }
        if (method === 'pipeline.status') {
          return { instanceId: pipelineInstanceId, revision: pipelineRevision, accounts: {} };
        }
        if (method === 'sync.now') {
          const syncParams = args.params || {};
          const syncAccountId = syncParams.account?.id || syncParams.accountId || ACCOUNT_IDS[0];
          const syncMailbox = syncParams.mailbox || 'INBOX';
          const ticket = ++syncTicket;
          syncTickets.set(ticket, { accountId: syncAccountId, mailbox: syncMailbox });
          emit('sync:event', { type: 'finished', ticket, simulated: true });
          return { ticket, started: true, account_id: syncAccountId, mailbox: syncMailbox, simulated: true };
        }
        if (method === 'sync.wait') {
          const ticket = Number(args.params?.ticket);
          if (!Number.isFinite(ticket) || !syncTickets.has(ticket)) throw new DemoUnsupportedError('sync.wait:unknown-ticket');
          const sync = syncTickets.get(ticket);
          syncTickets.delete(ticket);
          return { account_id: sync.accountId, mailbox: sync.mailbox, new_emails: 0, total_emails: visible(sync.accountId, sync.mailbox).length, success: true };
        }
        if (method === 'sync.status') return { status: 'idle', simulated: true };
        // Archive & delete jobs: the demo removes nothing from a server, so no job ever exists.
        if (method === 'abd.status') return { jobs: [], simulated: true };
        if (method === 'abd.set_token' || method === 'abd.pause' || method === 'abd.resume' || method === 'abd.cancel' || method === 'abd.dismiss') return { simulated: true };
        if (method.startsWith('abd.')) throw new DemoUnsupportedError(`daemon:${method}`);
        // Compose's send (the daemon's handlers/compose.rs): stage the copy in
        // the vault, then send it and drop the copy once "the server" holds
        // its own, as the daemon does. Built from the demo's own commands.
        if (method === 'compose.reply_context') return prepareDemoCompose(args.params || {}, { accounts: ACCOUNTS, values: settings, version: settingsVersion });
        if (method === 'compose.check') return checkDemoCompose(args.params || {}, { accounts: ACCOUNTS, values: settings, version: settingsVersion, now: now() });
        if (method === 'compose.receipts.remove_account') return { removed: 0, simulated: true };
        if (method === 'compose.stage' || method === 'compose.send') {
          const p = args.params || {};
          const acct = p.accountId || p.account?.id || ACCOUNT_IDS[0];
          const email = p.email || {};
          const composeRow = (uid, messageId, flags, source) => ({
            uid, from: plain({ name: p.account?.name || '', address: p.account?.fromEmail || p.account?.email || 'demo@mailvault.demo' }),
            to: String(email.to || '').split(',').map(address => address.trim()).filter(Boolean).map(address => ({ address, name: '' })),
            subject: email.subject || '', date: new Date().toISOString(), has_attachments: !!p.hasAttachments, message_id: messageId,
            in_reply_to: email.inReplyTo || null, references: email.references ? String(email.references).split(/\s+/) : null,
            snippet: p.snippet ?? String(email.text || '').slice(0, 200), flags, source,
          });
          if (method === 'compose.stage') {
            const built = await invoke('smtp_build_mime', { accountId: acct, account: p.account, email });
            let uid = Math.floor(Date.now() / 1000);
            while (find({ accountId: acct, mailbox: p.mailbox, uid })) uid += 1;
            await invoke('maildir_store', { accountId: acct, mailbox: p.mailbox, uid, rawSourceBase64: built.rawBase64, flags: ['draft', 'seen'] });
            return { uid, mailbox: p.mailbox, messageId: built.messageId, entry: composeRow(uid, built.messageId, ['draft', 'seen'], 'local_draft') };
          }
          const sent = await invoke('smtp_send_email', { accountId: acct, account: p.account, email: { ...email, messageId: p.messageId }, sentMailbox: p.sentMailbox });
          await invoke('maildir_delete', { accountId: acct, mailbox: p.mailbox, uid: p.uid });
          return { success: true, simulated: true, messageId: sent.messageId, entry: composeRow(p.uid, p.messageId, ['archived', 'seen'], 'local_sent') };
        }
        // Compose asks when its schedule panel opens; nothing is known here.
        if (method === 'scheduled.suggest_tz') return { headerOffsetMinutes: null, headerDateMs: null, rememberedTz: null };
        // The search bar's typeahead: the demo keeps no search index to read.
        if (method === 'search.suggest') return [];
        // Settings > Unsubscribe: the demo sends nothing anywhere, so nothing to list.
        if (method === 'unsubscribe.senders' || method === 'unsubscribe.history') return [];
        // Settings > Storage > Deleted emails: the demo keeps no deleted-mail bin.
        if (method === 'deleted.list') return [];
        // Send mail as: the demo asks no provider; the studio account "found"
        // its shared addresses in its own mail.
        if (method === 'aliases.discover') {
          const detected = args.params?.accountId === ACCOUNT_IDS[0]
            ? [
              { address: 'hello@primecut.studio', name: 'Prime Cut Studio', count: 12, source: 'sent_from' },
              { address: 'bookings@primecut.studio', name: '', count: 4, source: 'delivered_to' },
            ]
            : [];
          return { provider: { status: 'unsupported', aliases: [] }, detected };
        }
        // Each account's alias list (handlers/alias_store.rs), kept in the
        // demo's settings document the way the daemon keeps it.
        if (['aliases.list', 'aliases.add', 'aliases.remove', 'aliases.dismiss', 'aliases.refresh'].includes(method)) {
          const p = args.params || {};
          const id = p.accountId;
          const k = value => String(value || '').trim().toLowerCase();
          const state = settings['mailvault-settings']?.state || null;
          let aliases = [...(state?.aliases?.[id] || [])];
          let dismissed = [...(state?.dismissedAliases?.[id] || [])];
          const listed = address => aliases.some(a => k(a?.address) === k(address));
          const save = async (extra = {}) => {
            if (!state) throw new Error('errors.settingsNotLoaded');
            const patch = { 'mailvault-settings': { state: { aliases: { [id]: aliases }, dismissedAliases: { [id]: dismissed }, ...extra } } };
            await invoke('daemon_rpc', { method: 'settings.patch', params: { patch } });
          };
          if (method === 'aliases.list') return { aliases: aliases.filter(a => k(a?.address) && k(a.address) !== k(p.loginEmail)), dismissed };
          if (method === 'aliases.add') {
            const address = String(p.address || '').trim();
            if (!/^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/.test(address)) return { ok: false, reason: 'invalid' };
            if (k(address) === k(p.loginEmail)) return { ok: false, reason: 'login' };
            if (listed(address)) return { ok: false, reason: 'duplicate' };
            const alias = { address, name: String(p.name || '').trim(), source: ['provider', 'detected'].includes(p.source) ? p.source : 'manual' };
            aliases.push(alias);
            dismissed = dismissed.filter(d => k(d) !== k(address));
            await save();
            return { ok: true, alias, aliases, dismissed };
          }
          if (method === 'aliases.remove' || method === 'aliases.dismiss') {
            const gone = k(p.address);
            const cleared = method === 'aliases.remove' && !!gone && k(state?.sendAsAddresses?.[id]) === gone;
            if (method === 'aliases.remove') aliases = aliases.filter(a => k(a?.address) !== gone);
            if (gone && !dismissed.includes(gone)) dismissed.push(gone);
            await save(cleared ? { sendAsAddresses: { [id]: '' } } : {});
            return method === 'aliases.remove' ? { aliases, dismissed, defaultFromCleared: cleared } : { aliases, dismissed };
          }
          if (p.auto) return { scheduled: false };
          const found = await invoke('daemon_rpc', { method: 'aliases.discover', params: { accountId: id } });
          const fresh = entry => !dismissed.includes(k(entry.address)) && !listed(entry.address) && k(entry.address) !== k(p.loginEmail);
          const added = found.detected.filter(d => d.source === 'sent_from' && fresh(d)).map(d => ({ address: d.address, name: d.name, source: 'detected' }));
          aliases.push(...added);
          const suggestions = found.detected.filter(d => d.source === 'delivered_to' && fresh(d));
          if (added.length && state) await save();
          return { added, suggestions, providerStatus: found.provider.status, aliases, dismissed, displayName: null };
        }
        if (method === 'sync.watch' || method === 'sync.unwatch') return { success: true, simulated: true };
        // The demo's mail carries no authentication results and no codes to read.
        // The new-mail banner policy (handlers/notify.rs): the demo has no
        // rules to apply, so only a Focus session holds a banner.
        if (method === 'notify.arrival') {
          return { status: 'unavailable', reason: 'missing-proof', simulated: true };
        }
        if (method === 'notify.decide') {
          return (args.params || {}).focusHeld
            ? { deliver: false, reason: 'focus-hold' }
            : { deliver: true, reason: 'delivered-default' };
        }
        // Lifecycle messages (handlers/lifecycle.rs): the demo has no billing.
        // Explicit lesson picks live only in this demo session. No scheduled delivery.
        if (method === 'lifecycle.sync') return { rows: clone([...lessons.values()]) };
        if (method === 'lifecycle.deliver_tip') {
          const n = args.params?.n;
          if (!interactiveLessons || !Number.isInteger(n) || n < 1) return { rows: [], id: null };
          const id = 'tip:' + n;
          lessons.set(id, { id, kind: 'tip', atMs: now(), picked: true, seen: true, dismissed: false });
          return { id, rows: clone([...lessons.values()]) };
        }
        if (method === 'lifecycle.dismiss') lessons.delete(args.params?.id);
        if (method === 'lifecycle.mark_seen' || method === 'lifecycle.dismiss') return { ok: true };
        if (method === 'lifecycle.reset_tips') {
          const removed = lessons.size;
          lessons.clear();
          return { ok: true, removed };
        }
        // The settings document (handlers/settings.rs) over the same
        // `settings` object read/write_settings_json use.
        if (method.startsWith('backup.')) {
          const p = args.params || {};
          if (method === 'backup.records.code') return records.code();
          if (method === 'backup.records.cancel') return { stopping: false };
          if (method === 'backup.context') return { accepted: true, surfaceId: p.surfaceId, sessionId: p.sessionId, sequence: p.sequence };
          if (method === 'backup.schedule.get' || method === 'backup.schedule.status') return backupView();
          if (method === 'backup.schedule.set') {
            if (p.baseVersion != null && p.baseVersion !== settingsVersion) throw new Error('errors.settingsConflict');
            const apply = (target, patch) => { for (const [key, value] of Object.entries(patch)) { if (value === null) delete target[key]; else if (value && typeof value === 'object' && !Array.isArray(value)) { target[key] ||= {}; apply(target[key], value); } else target[key] = clone(value); } };
            settings['mailvault-settings'] ||= { version: 3, state: {} };
            apply(settings['mailvault-settings'].state, p.patch || {}); settingsVersion++;
            emit('settings-changed', { keys: ['mailvault-settings'], version: settingsVersion }); return backupView();
          }
          if (method === 'backup.uncopied') return { count: 0, emails: [] };
          if (method === 'backup.stop' || method === 'backup.cancel') return { accepted: true };
          if (method === 'backup.run_now') {
            if (backupRequests[p.requestId]) return clone(backupRequests[p.requestId]);
            const runId = `demo-backup-${++backupRevision}`; const executionId = runId;
            const rows = messages.filter(row => row.accountId === p.accountId && row.serverPresent);
            rows.forEach(row => { row.vaultPresent = true; row.vaultFlags = [...new Set([...(row.vaultFlags || []), 'archived'])]; });
            const result = { success: true, emails_backed_up: rows.length, errors: 0, external_copy_ok: true, duration_secs: 0 };
            const receipt = { accountId: p.accountId, runId, executionId, status: 'success', result, message: null };
            backupRequests[p.requestId] = receipt;
            const state = settings['mailvault-settings']?.state;
            if (state) {
              state.backupState ||= {}; state.backupHistory ||= {};
              state.backupState[p.accountId] = { ...(state.backupState[p.accountId] || {}), lastStatus: 'success', lastBackupTime: sessionNow, emailsBackedUp: (state.backupState[p.accountId]?.emailsBackedUp || 0) + rows.length };
              state.backupHistory[p.accountId] = [{ timestamp: sessionNow, success: true, emailsBackedUp: rows.length }, ...(state.backupHistory[p.accountId] || [])].slice(0, 5); settingsVersion++;
            }
            backupOutcomes.push({ intent: { accountId: p.accountId, runId, executionId, manual: true }, at: sessionNow, status: 'success', result, applied: true });
            emit('backup-schedule-changed', backupView()); emit('settings-changed', { keys: ['mailvault-settings'], version: settingsVersion }); emit('demo:state', { type: 'backup', accountId: p.accountId });
            return { accountId: p.accountId, runId, executionId, status: 'queued' };
          }
        }
        if (method === 'settings.get' || method === 'settings.patch' || method === 'settings.replace') {
          const p = args.params || {};
          if (method === 'settings.get') {
            const keys = Array.isArray(p.keys) ? p.keys : null;
            const values = Object.fromEntries(Object.entries(settings).filter(([k]) => !keys || keys.includes(k)));
            return { values: clone(values), version: settingsVersion };
          }
          const input = method === 'settings.patch' ? p.patch : p.values;
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('errors.settingsInvalid');
          if (Number.isInteger(p.baseVersion) && p.baseVersion !== settingsVersion) throw new Error('errors.settingsConflict');
          const rebased = method === 'settings.replace' && Object.hasOwn(p, 'bases');
          const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
          if (rebased && !object(p.bases)) throw new Error('errors.settingsInvalid');
          const before = JSON.stringify(settings);
          const next = clone(settings);
          // Match SettingsDoc's shared-store delta: unchanged baseline fields
          // preserve native writes; removed fields and nested null stay explicit.
          const canonical = value => JSON.stringify(value, (_key, item) => object(item)
            ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
          const storeDelta = (current, prior, edited) => {
            if (canonical(prior) === canonical(edited)) return current;
            if (!object(edited) || (prior != null && !object(prior))) return clone(edited);
            const out = object(current) ? current : {};
            for (const key of Object.keys(prior || {})) if (!Object.hasOwn(edited, key)) delete out[key];
            for (const [key, value] of Object.entries(edited)) {
              if (!Object.hasOwn(prior || {}, key) && value === null) out[key] = null;
              else if (canonical(prior?.[key]) !== canonical(value)) out[key] = storeDelta(out[key], prior?.[key] ?? null, value);
            }
            return out;
          };
          const mergePatch = (target, patch) => {
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
            const out = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
            for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else out[k] = mergePatch(out[k], v); }
            return out;
          };
          const changed = [];
          for (const [k, v] of Object.entries(input)) {
            const was = JSON.stringify(next[k]);
            if (v === null) delete next[k];
            else if (rebased && k === 'mailvault-settings' && Object.hasOwn(p.bases, k)) next[k] = storeDelta(next[k], p.bases[k], v);
            else next[k] = method === 'settings.patch' ? mergePatch(next[k], v) : clone(v);
            if (JSON.stringify(next[k]) !== was) changed.push(k);
          }
          if (JSON.stringify(next) === before) return { ...(rebased ? { values: clone(settings) } : {}), version: settingsVersion, changed: [] };
          settings = next;
          settingsVersion += 1;
          emit('demo:state', { type: 'settings' });
          emit('settings-changed', { keys: changed.sort(), version: settingsVersion });
          return { ...(rebased ? { values: clone(settings) } : {}), version: settingsVersion, changed: changed.sort() };
        }
        // Auto-cleanup rules: the demo deletes nothing from any server; a run
        // ends at once with nothing done.
        if (method === 'cleanup.status') return { running: false, lastRun: null, nextDueAt: null };
        if (method === 'cleanup.run_now') {
          emit('cleanup-run', { state: 'done', ran: false, lastRun: null });
          return { started: true, simulated: true };
        }
        if (method === 'cleanup.preview') return { ran: false, archived: 0, deleted: 0 };
        if (method === 'cleanup.rules.get') {
          const rules = settings['mailvault-settings']?.state?.cleanupRules;
          return { rules: (Array.isArray(rules) ? rules : []).map(r => ({ ...r, refused: null, runs: !!r?.enabled })) };
        }
        if (method === 'message.verify_sender') return { status: 'none', tooltip: [], issues: [], auth: { spf: null, dkim: null, dmarc: null }, dkim: null, simulated: true };
        if (method === 'message.code') return { code: null, needsBody: false, simulated: true };
        // The demo keeps every body and sets no daily limit.
        if (method === 'policy.accounts') {
          const none = { limitBytes: null, isProviderDefault: false, defaultCapOn: null, defaultCapOff: null };
          const accounts = {};
          for (const a of args.params?.accounts || []) {
            accounts[a.id] = {
              fetch: { mode: 'hoarder', windowMonths: 3, hoarderPremium: false, vaultHoldsCopies: true, recentWindowMonths: 0, keep: 'all', keepSinceMs: null },
              transfer: { gmail: false, capEnabled: false, warnEnabled: true, down: none, up: none, today: { down: 0, up: 0 }, warning: null },
            };
          }
          return { accounts };
        }
        if (method === 'policy.vault_mailboxes') return { mailboxes: [...(args.params?.dirs || [])] };
        // The demo's mail carries no tracking pixels and no links to flag: every
        // body is framed as given, every row wears only what it already carries.
        if (method === 'body.scan') return { trackers: [], count: 0, https: 0, remote: ((args.params?.html || '').match(/<img\b[^>]*\ssrc=["']?https:/gi) || []).length, summary: null, html: null, alerts: args.params?.links ? [] : null, maxAlertLevel: null, simulated: true };
        if (method === 'body.verdicts') return { rows: {}, trackers: {}, simulated: true };
        if (method === 'body.classify_links') return (args.params?.links || []).map(() => ({ level: null, reason: '', actualDomain: null, textDomain: null }));
        if (method === 'body.info') return { trackerPatterns: null, simulated: true };
        // "Is the server copy gone?": the demo's own server rows answer, and
        // nothing is stamped (its custody lives on the rows themselves).
        if (method === 'custody.probe_server_copy') {
          const p = args.params || {};
          const own = find({ accountId: p.accountId, mailbox: p.mailbox, uid: p.uid });
          const messageId = own?.messageId || p.messageId;
          if (!messageId) return { state: 'unknown', reason: 'no-message-id' };
          const sweep = await invoke('imap_find_message_id', { account: p.account, accountId: p.accountId, messageId });
          if (sweep.found.length) return { state: 'present', locations: sweep.found, cleared: false };
          return { state: 'unknown', reason: 'not-in-vault', simulated: true };
        }
        if (method === 'sync.events') {
          const timeoutMs = Math.min(25000, Math.max(1, Number(args.params?.timeoutMs ?? args.timeoutMs ?? 25000)));
          // Keep the scheduler's long poll asynchronous. Resolving synchronously
          // makes its while-loop monopolise the browser microtask queue.
          await new Promise(resolve => setTimeout(resolve, timeoutMs));
          return { gen: Number(args.params?.since ?? args.since ?? 0), changes: [],
            notifications: [], resyncRequired: false, instanceId: refreshInstanceId, simulated: true };
        }
        // Like the daemon: mail the server lost leaves the classified set.
        const classified = args => messages.filter(row => (!paramsAccountId(args) || row.accountId === paramsAccountId(args)) && (row.serverPresent || row.vaultPresent) && !row.serverDeleted);
        if (method === 'classification.summary') {
          const rows = classified(args);
          const byCategory = { newsletter: 0, promotional: 0, notification: 0, transactional: 0, personal: 0, work: 0, 'spam-likely': 0 };
          const byAction = {};
          rows.forEach(row => { const result = classificationFor(row); byCategory[result.category] = (byCategory[result.category] || 0) + 1; byAction[result.action] = (byAction[result.action] || 0) + 1; });
          return { total: rows.length, classified: rows.length, by_category: byCategory, by_action: byAction, by_importance: { normal: rows.length }, simulated: true };
        }
        if (method === 'classification.results') {
          return classified(args).map(row => {
            const override = classificationOverrides.get(row.messageId) || {};
            const result = classificationFor(row);
            return { ...header(row), from: row.from?.address || row.from?.name || '', messageId: row.messageId, classification: { ...result, confidence: 0.95, classified_at: row.date, model_used: 'demo-rules', source: override.category ? 'override' : 'demo-rules' } };
          });
        }
        if (method === 'classification.run' || method === 'classification.reclassify_all') return { started: true, simulated: true };
        if (method === 'classification.cancel') return { cancelled: true, simulated: true };
        if (method === 'classification.status') return { status: 'Idle', classified: messages.filter(row => row.serverPresent || row.vaultPresent).length, total: messages.length, skipped_by_rules: 0, queue_depth: 0, phase: 'idle', simulated: true };
        if (method === 'classification.override') {
          const override = { category: args.params?.category, action: args.params?.action, importance: args.params?.importance };
          classificationOverrides.set(args.params?.messageId, override);
          emit('demo:state', { type: 'classification' });
          return { messageId: args.params?.messageId, ...override, simulated: true };
        }
        // Learned rules: the daemon's learning.* with a domain rule per
        // correction (no address or subject rules) and the demo's accuracy stats.
        if (method.startsWith('learning.')) {
          const id = paramsAccountId(args);
          const p = args.params || {};
          const fb = clone(learning.get(id) || { rules: [], corrections: [], stats: { totalClassified: messages.length, totalCorrected: 0, accuracyRate: 1 } });
          const keep = () => { learning.set(id, fb); emit('demo:state', { type: 'learning' }); };
          const nowIso = new Date().toISOString();
          if (method === 'learning.rules') return fb.rules;
          if (method === 'learning.stats') return { ...fb.stats, rulesCount: fb.rules.length, correctionsCount: fb.corrections.length };
          if (method === 'learning.record_correction') {
            const { email = {}, correction = {} } = p;
            fb.corrections.push({ ...email, ...correction, timestamp: nowIso });
            fb.stats.totalCorrected = (fb.stats.totalCorrected || 0) + 1;
            if (fb.stats.totalClassified > 0) fb.stats.accuracyRate = 1 - fb.stats.totalCorrected / fb.stats.totalClassified;
            const at = (email.from || '').lastIndexOf('@');
            const domain = at > 0 ? email.from.slice(at + 1).replace(/>/g, '').toLowerCase() : null;
            const existing = domain && fb.rules.find(r => r.pattern?.fromDomain === domain && r.category === correction.correctedCategory);
            let rule = null;
            if (existing) existing.confidence = Math.min(0.99, (existing.confidence || 0.95) + 0.01);
            else if (domain) {
              rule = { id: `r-${Date.now()}`, type: 'sender-action', pattern: { fromDomain: domain }, category: correction.correctedCategory, importance: null, action: correction.correctedAction, confidence: 0.95, learnedFrom: 1, createdAt: nowIso, source: 'learned' };
              fb.rules.push(rule);
            }
            keep();
            return { correctionSaved: true, ruleGenerated: !!rule, rule };
          }
          if (method === 'learning.save_rule') {
            const at = fb.rules.findIndex(r => r.id === p.rule?.id);
            if (at >= 0) fb.rules[at] = { ...fb.rules[at], ...p.rule }; else fb.rules.push(p.rule);
            keep();
            return { saved: true };
          }
          if (method === 'learning.delete_rule') { fb.rules = fb.rules.filter(r => r.id !== p.ruleId); keep(); return { deleted: true }; }
          if (method === 'learning.export') {
            const rules = fb.rules.map(r => ({ type: r.type, pattern: { ...(r.pattern?.fromDomain ? { fromDomain: r.pattern.fromDomain } : {}), ...(r.pattern?.subjectContains ? { subjectContains: r.pattern.subjectContains } : {}) }, category: r.category, importance: r.importance, action: r.action, confidence: r.confidence }));
            const payload = { version: 1, exportedAt: nowIso, rulesCount: rules.length, rules };
            return { payload, json: JSON.stringify(payload, null, 2) };
          }
          if (method === 'learning.import') {
            const data = p.data;
            if (!data?.version || !Array.isArray(data.rules)) return { valid: false, errorKey: 'svc.ruleExporter.invalidFormatMissingVersionRules', errorParams: null };
            if (data.version > 1) return { valid: false, errorKey: 'svc.ruleExporter.unsupportedFormatVersionAppSupports', errorParams: { data: data.version, EXPORT_VERSION: 1 } };
            let imported = 0;
            for (const r of data.rules.filter(r => r?.pattern && r?.type)) {
              if (fb.rules.some(x => x.pattern?.fromDomain === r.pattern.fromDomain && x.category === (r.category || null) && x.action === (r.action || null))) continue;
              fb.rules.push({ id: `r-imp-${Date.now()}-${imported}`, type: r.type, pattern: r.pattern, category: r.category || null, importance: r.importance || null, action: r.action || null, confidence: r.confidence || 0.8, learnedFrom: 0, createdAt: nowIso, source: 'imported' });
              imported += 1;
            }
            if (imported > 0) keep();
            return { valid: true, imported };
          }
        }
        if (method.startsWith('snapshot.')) {
          const snapshotAccountId = args.params?.accountId || ACCOUNT_IDS[0];
          const snapshotManifest = (requestedMailboxes = null) => {
            const allowed = Array.isArray(requestedMailboxes) && requestedMailboxes.length ? new Set(requestedMailboxes) : null;
            const snapshotRows = messages.filter(row => row.accountId === snapshotAccountId && row.vaultPresent && (!allowed || allowed.has(row.mailbox)));
            return { account_id: snapshotAccountId, account_email: ACCOUNTS.find(row => row.id === snapshotAccountId)?.email, timestamp: new Date().toISOString(), mailboxes: Object.fromEntries([...new Set(snapshotRows.map(row => row.mailbox))].map(path => [path, { total_emails: snapshotRows.filter(row => row.mailbox === path).length, emails: snapshotRows.filter(row => row.mailbox === path).map(row => ({ uid: row.uid, subject: row.subject, from: clone(row.from), date: row.date, flags: [...row.flags], size: row.text.length })) }])) };
          };
          const keyPrefix = `${snapshotAccountId}|`;
          if (method === 'snapshot.list') {
            if (!capsuleInitialized.has(snapshotAccountId)) { timeCapsules.set(`${keyPrefix}demo-time-capsule.json`, snapshotManifest()); capsuleInitialized.add(snapshotAccountId); emit('demo:state', { type: 'time-capsule' }); }
            return [...timeCapsules.entries()].filter(([key]) => key.startsWith(keyPrefix)).map(([key, value]) => ({ timestamp: value.timestamp, filename: key.slice(keyPrefix.length), size_bytes: JSON.stringify(value).length, total_emails: Object.values(value.mailboxes).reduce((total, box) => total + box.total_emails, 0), mailbox_count: Object.keys(value.mailboxes).length, simulated: true })).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
          }
          if (method === 'snapshot.load') {
            const filename = args.params?.filename || 'demo-time-capsule.json';
            const loaded = timeCapsules.get(`${keyPrefix}${filename}`);
            if (!loaded) throw new DemoUnsupportedError(`snapshot:${filename} is no longer available`);
            return clone(loaded);
          }
          if (method === 'snapshot.delete') { timeCapsules.delete(`${keyPrefix}${args.params?.filename}`); emit('demo:state', { type: 'time-capsule' }); return { deleted: true, simulated: true }; }
          const filename = `demo-time-capsule-${++capsuleSeq}.json`;
          const manifest = snapshotManifest(args.params?.mailboxes); timeCapsules.set(`${keyPrefix}${filename}`, manifest); capsuleInitialized.add(snapshotAccountId); emit('demo:state', { type: 'time-capsule' });
          return { timestamp: manifest.timestamp, filename, size_bytes: JSON.stringify(manifest).length, total_emails: Object.values(manifest.mailboxes).reduce((total, box) => total + box.total_emails, 0), mailbox_count: Object.keys(manifest.mailboxes).length, simulated: true };
        }
        throw new DemoUnsupportedError(`daemon:${method || 'unknown'}`);
      }
      case 'take_pending_mailto': return null;
      case 'take_pending_activation': return null;
      case 'take_notification_open': return null;
      case 'take_notification_deletes': return [];
      case ['send', 'notification'].join('_'): return { success: true, simulated: true };
      case 'check_running_from_dmg': return false;
      case 'read_logs': return '[demo] MailVault browser session — no native logs';
      case 'read_anonymous_logs': return '[demo] MailVault browser session — no native logs';
      case 'clear_logs': return { success: true, simulated: true };
      case 'op_journal_read': return clone(journal);
      case 'op_journal_queue': { const entry = { ...(args.entry || {}), id: journal.length + 1, at: sessionNow }; journal.push(entry); emit('demo:state', { type: 'journal' }); return entry.id; }
      case 'op_journal_clear': {
        const uids = new Set(args.uids || []);
        for (let index = journal.length - 1; index >= 0; index -= 1) {
          const entry = journal[index];
          // An `id` names the one entry; without it, every entry of the op,
          // account and folder (the daemon also matches the arg).
          const named = args.id != null ? entry.id === args.id
            : entry.op === args.op && entry.accountId === args.accountId && entry.mailbox === args.mailbox;
          if (!named || !entry.uids?.some(uid => uids.has(uid))) continue;
          entry.uids = entry.uids.filter(uid => !uids.has(uid));
          if (!entry.uids.length) journal.splice(index, 1);
        }
        emit('demo:state', { type: 'journal' });
        return null;
      }
      // The daemon's delete queue: the demo has no server to refuse a delete,
      // so a submit lands at once, the way `imap_delete_email` does here.
      case 'delete_queue.submit': {
        const landed = [];
        for (const uid of args.uids || []) {
          const out = await invoke('imap_delete_email', { accountId: args.accountId, mailbox: args.mailbox, uid, mode: args.mode });
          landed.push({ kind: 'deleted', uid, trash: out?.trash ?? null, trashUid: out?.trashUid ?? null, binId: null });
        }
        emit('delete-queue-landed', { accountId: args.accountId, mailbox: args.mailbox, landed });
        return { landed, queued: [], dropped: [] };
      }
      case 'delete_queue.list': return clone(journal.filter(entry => entry.op === 'delete').map(entry => ({ attempts: 0, failures: {}, ...entry })));
      // The undo of a delete: each item moved back out of Trash (its Trash
      // uid, else its Message-ID there) through the demo's own move. The demo
      // keeps no bin, so what Trash no longer holds cannot come back.
      case 'messages.restore': {
        const restored = [];
        const failed = [];
        for (const item of args.items || []) {
          const inTrash = item.trash && (item.trashUid != null
            ? find({ accountId: item.accountId, mailbox: item.trash, uid: item.trashUid })
            : messages.find(m => m.accountId === item.accountId && m.mailbox === item.trash && item.messageId && m.messageId === item.messageId));
          const out = inTrash ? await invoke('imap_move_emails', { accountId: item.accountId, uids: [inTrash.uid], sourceMailbox: item.trash, targetMailbox: item.mailbox }) : null;
          if (out?.newUids?.length) restored.push({ accountId: item.accountId, mailbox: item.mailbox, uid: item.uid, newUid: out.newUids[0] });
          else failed.push({ accountId: item.accountId, mailbox: item.mailbox, uid: item.uid, error: 'deletedBin.goneFromTrash' });
        }
        return { restored, failed };
      }
      // The replay pass: every owed delete lands, as a submit does here.
      case 'delete_queue.run': {
        const counts = { attempted: 0, done: 0, failed: 0, dropped: 0, skipped: 0, kept: 0 };
        for (const entry of journal.filter(item => item.op === 'delete')) {
          const landed = [];
          for (const uid of entry.uids || []) {
            const out = await invoke('imap_delete_email', { accountId: entry.accountId, mailbox: entry.mailbox, uid, mode: entry.arg?.mode || 'auto' });
            landed.push({ kind: 'deleted', uid, trash: out?.trash ?? null, trashUid: out?.trashUid ?? null, binId: null });
          }
          journal.splice(journal.indexOf(entry), 1);
          counts.attempted += landed.length;
          counts.done += landed.length;
          if (landed.length) emit('delete-queue-landed', { accountId: entry.accountId, mailbox: entry.mailbox, landed });
          emit('delete-queue-changed', {});
          emit('demo:state', { type: 'journal' });
        }
        if ((args?.reason || 'manual') !== 'manual') emit('delete-queue-status', { kept: 0, refused: 0, online: true });
        return counts;
      }
      case 'delete_queue.cancel': {
        const uids = new Set(args.uids || []);
        const entry = journal.find(item => item.id === args.id && item.op === 'delete');
        if (entry) {
          entry.uids = (entry.uids || []).filter(uid => !uids.has(uid));
          if (!entry.uids.length) journal.splice(journal.indexOf(entry), 1);
          emit('delete-queue-changed', {});
          emit('demo:state', { type: 'journal' });
        }
        return null;
      }
      case 'bulk.status': {
        const status = { active: clone(activeBulk), pending: activeBulk ? null : bulkPendingSnapshot() };
        if (args.operationId && args.attemptId) {
          if (args.fenceUnstarted && !bulkAdmissions.has(args.attemptId)) bulkAdmissions.set(args.attemptId, { operationId: args.operationId, attemptId: args.attemptId, state: 'fenced' });
          const admission = bulkAdmissions.get(args.attemptId);
          status.admission = admission?.operationId === args.operationId ? clone(admission) : null;
        }
        return status;
      }
      case 'bulk.start': case 'bulk.resume': {
        if (typeof args.operationId !== 'string' || !args.operationId) throw new Error('errors.bulkMissingId');
        const attemptId = args.attemptId || `demo-attempt-${++bulkAttemptSeq}`;
        if (bulkAdmissions.get(attemptId)?.state === 'fenced') throw new Error('errors.bulkStale');
        if (activeBulk) {
          if (activeBulk.id === args.operationId) return clone(activeBulk);
          throw new Error('errors.operationRunning');
        }
        if (command === 'bulk.resume') {
          const pending = bulkPendingSnapshot();
          if (!pending || pending.id !== args.operationId) throw new Error('errors.bulkStale');
          // A browser has no durable native provider identity receipt.
          throw new Error('errors.bulkIdentityUncertain');
        }
        if (!['archive', 'delete', 'archive_and_delete', 'archive_backup_delete', 'delete_everywhere'].includes(args.type)) throw new Error('errors.bulkUnsupported');
        if (bulkPendingSnapshot()) throw new Error('errors.bulkPendingChoice');
        if (!args.scope || !Array.isArray(args.scope.keys)) throw new Error('errors.bulkPendingInvalid');
        const total = args.scope.keys.length;
        activeBulk = { id: args.operationId, attemptId, type: args.type, status: 'starting', currentPhase: ['delete', 'delete_everywhere'].includes(args.type) ? 'delete' : 'archive', total, completed: 0, remaining: total, errors: 0, skipped: 0, skippedLocal: 0, simulated: true };
        bulkAdmissions.set(attemptId, { operationId: args.operationId, attemptId, state: 'running', ownerAttemptId: attemptId });
        const reply = clone(activeBulk);
        // A lifecycle stub, with no real provider/filesystem authority. Report
        // held messages honestly rather than pretending a browser deleted mail.
        setTimeout(() => {
          if (!activeBulk || activeBulk.id !== args.operationId || activeBulk.attemptId !== attemptId) return;
          activeBulk.status = activeBulk.status === 'cancelling' ? 'cancelled' : 'complete';
          activeBulk.result = args.type === 'delete_everywhere'
            ? { deleted: 0, failed: total, queuedBackup: 0, needsResync: total }
            : { removed: 0, keptNotArchived: total, keptBackupUnreachable: 0, keptCopyMismatch: 0, keptDeleteFailed: 0 };
          const operation = clone(activeBulk); activeBulk = null;
          bulkAdmissions.set(attemptId, { operationId: args.operationId, attemptId, state: 'done', ownerAttemptId: attemptId });
          emit('bulk-progress', { operationId: args.operationId, attemptId, finished: true, operation });
        }, 0);
        emit('bulk-progress', { operationId: args.operationId, attemptId, finished: false, operation: reply });
        return reply;
      }
      case 'bulk.cancel': {
        if (!args.operationId) throw new Error('errors.bulkMissingId');
        if (!activeBulk || activeBulk.id !== args.operationId) throw new Error('errors.bulkStale');
        activeBulk.status = 'cancelling';
        return { id: args.operationId, status: 'cancelling', simulated: true };
      }
      case 'bulk.discard': {
        if (typeof args.operationId !== 'string' || !args.operationId) throw new Error('errors.bulkMissingId');
        if (activeBulk) throw new Error('errors.operationRunning');
        const pending = bulkPendingSnapshot();
        if (!pending || pending.id !== args.operationId) throw new Error('errors.bulkStale');
        pendingOperation = null;
        return null;
      }
      case 'read_pending_operation': return pendingOperation;
      case 'save_pending_operation': allowLegacyPendingWrite(args.operation); pendingOperation = args.operation || null; return null;
      case 'clear_pending_operation': allowLegacyPendingWrite(); pendingOperation = null; return null;
      case 'get_migration_state': return migrationState;
      case 'remove_migrated_emails': {
        const removed = migratedCopies.length;
        messages = messages.filter(row => !migratedCopies.includes(row));
        migratedCopies = [];
        migrationState = null;
        return { removed, left: 0, simulated: true };
      }
      case 'clear_migration_state_cmd': migrationState = null; return null;
      case 'maildir_migrate_json_to_eml': case 'maildir_migrate_email_dirs': return { migrated: 0, skipped: 0, simulated: true };
      case 'maildir_repair_generation': return { repaired: false, simulated: true };
      case 'vault_rebind_uids': return { rebound: [] };
      case 'imap_fetch_changed_flags': return { changes: [] };
      case 'vault_apply_flags': {
        const changes = args.changes || [];
        for (const change of changes) {
          const row = find({ accountId, mailbox, uid: change.uid });
          if (row?.vaultPresent) {
            row.flags = [...(change.flags || row.flags)];
            const markers = (row.vaultFlags || []).filter(flag => flag === 'archived' || flag === 'draft');
            const mirrored = row.flags.map(flag => ({ '\\Seen': 'seen', '\\Flagged': 'flagged', '\\Answered': 'replied' }[flag])).filter(Boolean);
            row.vaultFlags = [...new Set([...markers, ...mirrored])];
          }
        }
        emit('demo:state', { type: 'flags' });
        return { renamed: changes.length, mirrored: 0, index_patched: changes.length, sidecars_patched: changes.length, simulated: true };
      }
      case 'records_call': return records.call(args.method, args.params);
      case 'records_start': return records.start(args.params);
      case 'backup_scan_uids': {
        if (!externalBackupPath) return null;
        const scanAccountId = accountId || ACCOUNTS.find(item => item.email === args.email)?.id;
        return messages.filter(row => row.accountId === scanAccountId && row.mailbox === mailbox && row.vaultPresent).map(row => row.uid);
      }
      case 'backup_get_external_location': return externalBackupPath ? { path: externalBackupPath, displayPath: externalBackupPath, status: 'ready', simulated: true } : null;
      case 'backup_validate_external_location': return { status: 'simulated', displayPath: 'Browser session backup', lastValidatedAt: sessionNow, simulated: true };
      case 'backup_save_external_location': externalBackupPath = args.path || args.location || 'browser-downloads'; emit('demo:state', { type: 'backup-location' }); return { status: 'ready', path: externalBackupPath, displayPath: externalBackupPath, lastValidatedAt: sessionNow, simulated: true };
      case 'backup_clear_external_location': externalBackupPath = null; emit('demo:state', { type: 'backup-location' }); return null;
      case 'backup_migrate_legacy_path': return { status: 'simulated', displayPath: 'Browser session backup', lastValidatedAt: sessionNow, simulated: true };
      case 'backup_run_account': {
        const accountRows = messages.filter(row => row.accountId === args.accountId && row.serverPresent);
        accountRows.forEach(row => { row.vaultPresent = true; row.vaultFlags = [...new Set([...(row.vaultFlags || []), 'archived'])]; row._origin = row._origin || 'local'; row.source = row.source || 'local'; });
        emit('demo:state', { type: 'backup', accountId: args.accountId });
        // Fire-and-forget, like the daemon: the reply is only an ACK, and the
        // outcome rides on the run's terminal `backup-progress` frame — which
        // is what `backupScheduler.js` awaits. Without this emit the demo's
        // "Back up now" would spin forever. `vite.demo.config.js` aliases
        // `@tauri-apps/api/event` onto this same bus, so the scheduler's own
        // listener receives it.
        emit('backup-progress', {
          account_id: args.accountId, folder: 'Complete',
          total_folders: 1, completed_folders: 1,
          total_emails: accountRows.length, completed_emails: accountRows.length,
          errors: 0, active: false, last_error: null, missing_in_folder: 0,
          cancelled: false, success: true,
          external_copy_ok: true, external_copy_error: null, external_copy_failed_count: 0,
        });
        return { runId: args.accountId, simulated: true };
      }
      case 'backup_status': {
        const accountRows = messages.filter(row => !accountId || row.accountId === accountId);
        // Coverage compares the server inventory with matching local copies.
        // Local-only mail is valuable, but it is not part of this backup run;
        // counting it in `total_app` makes a healthy percentage exceed 100%.
        const serverRows = accountRows.filter(row => row.serverPresent);
        const backedRows = serverRows.filter(row => row.vaultPresent);
        const folders = [...new Set(accountRows.map(row => row.mailbox))].map(path => {
          const folderServer = serverRows.filter(row => row.mailbox === path);
          const folderBacked = backedRows.filter(row => row.mailbox === path);
          return { path, name: path.split('/').pop(), server_count: folderServer.length, app_count: folderBacked.length, app_have: folderBacked.length, external_count: externalBackupPath ? folderBacked.length : 0, external_have: externalBackupPath ? folderBacked.length : 0, children: [] };
        });
        return { folders, total_server: serverRows.length, total_app: backedRows.length, total_external: externalBackupPath ? backedRows.length : 0, total_app_have: backedRows.length, total_external_have: externalBackupPath ? backedRows.length : 0, exact: true, unique: uniqueOf(serverRows.length, backedRows.length), external_available: !!externalBackupPath, status: 'idle', copied: backedRows.length, total: serverRows.length, simulated: true };
      }
      case 'backup_verify': return { folders: [], total_server: 0, total_app: messages.filter(row => row.vaultPresent).length, total_external: 0, external_available: false, simulated: true };
      case 'backup_cancel': return { cancelled: true, simulated: true };
      // Settings > Backup: server rows this session shows with no vault copy,
      // counted per folder and saved as the daemon does (vault_gap.rs): the
      // save answers at once and ends on a terminal `backup-progress` frame.
      case 'vault_gap_count': case 'vault_gap_save': {
        if (!ACCOUNT_IDS.includes(accountId)) throw new Error(`E_ACCOUNT_NOT_FOUND: ${accountId}`);
        const missing = messages.filter(row => row.accountId === accountId && row.serverPresent && !row.vaultPresent);
        const folders = [...new Set(missing.map(row => row.mailbox))];
        if (command === 'vault_gap_count') {
          return { count: missing.length, vaultReachable: true, partial: false, byMailbox: folders.map(path => ({ mailbox: path, count: missing.filter(row => row.mailbox === path).length, partial: false })) };
        }
        missing.forEach(row => { row.vaultPresent = true; row.vaultFlags = [...new Set([...(row.vaultFlags || []), 'archived'])]; });
        emit('demo:state', { type: 'backup', accountId });
        emit('backup-progress', {
          account_id: accountId, folder: 'Complete',
          total_folders: folders.length, completed_folders: folders.length,
          total_emails: missing.length, completed_emails: missing.length,
          errors: 0, active: false, last_error: null, missing_in_folder: 0,
          cancelled: false, success: true,
          external_copy_ok: true, external_copy_error: null, external_copy_failed_count: 0,
        });
        return { runId: accountId, started: true };
      }
      case 'preview_notification_sound': return { success: true, simulated: true };
      case 'get_transfer_stats': {
        const stats = {};
        for (const item of ACCOUNTS) {
          const days = {}; for (let index = 0; index < 7; index += 1) { const date = new Date(sessionNow - index * 86400000).toISOString().slice(0, 10); days[date] = { down: 175000 + index * 10000, up: 12000 + index * 1000 }; }
          stats[item.id] = { today: { down: 245000, up: 18000 }, week: { down: 1240000, up: 98000 }, month: { down: 5400000, up: 360000 }, year: { down: 44000000, up: 3200000 }, days };
        }
        return { accounts: args.accountId ? { [args.accountId]: stats[args.accountId] } : stats, simulated: true };
      }
      case 'vault_get_status': return { status: 'ready', displayPath: 'Browser demo vault', missing: false, platform: 'browser', simulated: true };
      case 'count_local_folder': return { count: local(accountId, mailbox).length, simulated: true };
      case 'maildir_orphan_stats': return { count: 0, bytes: 0 };
      case 'maildir_purge_orphans': return { removed: 0, bytes: 0, simulated: true };
      case 'imap_get_mailboxes': case 'list_mailboxes': return { mailboxes: clone(accountMailboxes(accountId)) };
      case 'imap_get_emails': {
        const rows = visible(accountId, mailbox).sort((a, b) => b.uid - a.uid);
        const limit = args.limit || 200;
        return { emails: rows.slice(0, limit).map(header), total: rows.length };
      }
      case 'imap_check_mailbox_status': {
        const rows = visible(accountId, mailbox); const max = rows.reduce((highest, row) => Math.max(highest, row.uid), 0);
        return { exists: rows.length, uidValidity: 1, uidNext: max + 1, highestModseq: max + 1 };
      }
      case 'imap_folder_status': return (args.mailboxes || []).map(path => { const rows = visible(accountId, path); return { path, messages: rows.length, unseen: rows.filter(row => !row.flags.includes('\\Seen')).length, uidNext: rows.reduce((max, row) => Math.max(max, row.uid), 0) + 1, uidValidity: 1 }; });
      case 'imap_search_all_uids': return { uids: visible(accountId, mailbox).map(row => row.uid) };
      case 'imap_search_emails': {
        const query = String(args.query || '').trim().toLowerCase();
        const filters = args.filters || {};
        const rows = visible(accountId, mailbox).filter(row => {
          const haystack = [row.subject, row.text, row.from?.name, row.from?.address, ...(row.to || []).map(item => item.address)].join(' ').toLowerCase();
          if (query && !haystack.includes(query)) return false;
          if (filters.from && !row.from?.address?.toLowerCase().includes(String(filters.from).toLowerCase()) && !row.from?.name?.toLowerCase().includes(String(filters.from).toLowerCase())) return false;
          if (filters.since && row.date < filters.since) return false;
          if (filters.before && row.date > filters.before) return false;
          return true;
        }).sort((a, b) => b.uid - a.uid);
        return { emails: rows.map(header), total: rows.length, simulated: true };
      }
      case 'imap_fetch_headers_by_uids': return (args.uids || []).map(uid => find({ accountId, mailbox, uid })).filter(Boolean).map(header);
      case 'imap_get_email': { const row = find({ accountId, mailbox, uid: args.uid }); return { email: row ? clone(row) : null }; }
      case 'imap_get_email_light': { const row = find({ accountId, mailbox, uid: args.uid }); return { email: row ? header(row) : null }; }
      case 'imap_set_flags': {
        const row = find({ accountId, mailbox, uid: args.uid }); if (row) row.flags = args.action === 'remove' ? row.flags.filter(flag => !(args.flags || []).includes(flag)) : [...new Set([...row.flags, ...(args.flags || [])])];
        emit('demo:state', { type: 'flags', id: row?.id }); return { success: true, simulated: true };
      }
      case 'imap_delete_email': {
        const row = find({ accountId, mailbox, uid: args.uid }); let trash = null; let trashUid = null; if (row) {
          if (demoDeleteGoesToTrash(args.mode, mailbox)) {
            trash = 'Trash';
            trashUid = Math.max(0, ...messages.filter(item => item.accountId === accountId && item.mailbox === 'Trash').map(item => item.uid)) + 1;
            messages.push({ ...row, id: `demo-${accountId}-Trash-${trashUid}`, mailbox: 'Trash', _mailbox: 'Trash', uid: trashUid, localId: `${accountId}-Trash-${trashUid}`, serverPresent: true, serverDeleted: false, serverAbsent: false, vaultPresent: false, _origin: null, source: 'server' });
          }
          row.serverPresent = false; row.serverDeleted = true; row.serverAbsent = true;
        }
        emit('demo:state', { type: 'server-delete', id: row?.id }); return { success: true, trash, trashUid, simulated: true };
      }
      case 'imap_move_emails': {
        const newUids = [];
        for (const uid of args.uids || []) {
          const row = find({ accountId, mailbox: args.sourceMailbox, uid });
          if (!row) continue;
          const existingLocal = messages.find(item => item !== row && item.accountId === accountId && item.messageId === row.messageId && item.mailbox === args.targetMailbox && item.vaultPresent);
          if (existingLocal && !row.vaultPresent) {
            existingLocal.serverPresent = true; existingLocal.serverAbsent = false; existingLocal.serverDeleted = false;
            messages = messages.filter(item => item !== row);
          } else {
            row.mailbox = args.targetMailbox; row._mailbox = args.targetMailbox; row.localId = `${accountId}-${args.targetMailbox}-${row.uid}`; row.id = `demo-${accountId}-${args.targetMailbox}-${row.uid}`;
          }
          newUids.push(row.uid);
        }
        emit('demo:state', { type: 'move' }); return { success: true, simulated: true, newUids };
      }
      case 'imap_create_mailbox': {
        const path = args.path || 'New folder';
        const scoped = accountMailboxAdds.get(accountId) || [];
        if (!mailboxPaths().includes(path) && !scoped.some(item => item.path === path)) { scoped.push({ path, name: path.split('/').pop(), delimiter: '/', flags: ['\\HasNoChildren'] }); accountMailboxAdds.set(accountId, scoped); }
        emit('demo:state', { type: 'mailbox-create', path }); return { success: true, path, simulated: true };
      }
      case 'imap_rename_mailbox': {
        const from = args.from; const to = args.to;
        for (const row of messages) if (row.accountId === accountId && (row.mailbox === from || row.mailbox.startsWith(`${from}/`))) { row.mailbox = `${to}${row.mailbox.slice(from.length)}`; row._mailbox = row.mailbox; row.localId = `${row.accountId}-${row.mailbox}-${row.uid}`; }
        const rename = nodes => (nodes || []).forEach(node => { if (node.path === from || node.path.startsWith(`${from}/`)) { node.path = `${to}${node.path.slice(from.length)}`; node.name = node.path.split('/').pop(); } rename(node.children); });
        rename(mailboxList);
        const custom = accountMailboxAdds.get(accountId) || [];
        custom.forEach(node => { if (node.path === from || node.path.startsWith(`${from}/`)) { node.path = `${to}${node.path.slice(from.length)}`; node.name = node.path.split('/').pop(); } });
        emit('demo:state', { type: 'mailbox-rename', from, to }); return { success: true, simulated: true };
      }
      case 'imap_delete_mailbox': {
        const paths = args.paths || [args.path];
        mailboxList = mailboxList.filter(node => !paths.includes(node.path) && !paths.some(path => node.path.startsWith(`${path}/`)));
        const custom = accountMailboxAdds.get(accountId) || [];
        accountMailboxAdds.set(accountId, custom.filter(node => !paths.includes(node.path) && !paths.some(path => node.path.startsWith(`${path}/`))));
        for (const path of paths) messages = messages.filter(row => !(row.accountId === accountId && (row.mailbox === path || row.mailbox.startsWith(`${path}/`))));
        emit('demo:state', { type: 'mailbox-delete', paths }); return { success: true, simulated: true };
      }
      case 'imap_ensure_sent_mailbox': return 'Sent';
      case 'smtp_build_mime': case 'smtp_build_draft_mime': {
        const email = args.email || {}; const built = buildMime(accountId, email); builtMimes.set(`${accountId}|${email.subject || ''}|${email.to || ''}|${email.cc || ''}`, built); return built;
      }
      case 'smtp_send_email': {
        const email = args.email || {}; const targetAccount = args.account?.id || accountId || ACCOUNT_IDS[0]; const uid = Math.max(0, ...messages.filter(row => row.accountId === targetAccount).map(row => row.uid)) + 1;
        const built = builtMimes.get(`${targetAccount}|${email.subject || ''}|${email.to || ''}|${email.cc || ''}`) || buildMime(targetAccount, email);
        const sent = makeMessage({ accountId: targetAccount, mailbox: args.sentMailbox || 'Sent', uid, from: plain({ name: ACCOUNTS.find(row => row.id === targetAccount)?.name || 'Demo sender', address: ACCOUNTS.find(row => row.id === targetAccount)?.email || 'demo@mailvault.demo' }), to: email.to, cc: email.cc ? (Array.isArray(email.cc) ? email.cc : String(email.cc).split(',').map(address => plain({ name: '', address: address.trim() }))) : [], bcc: email.bcc ? (Array.isArray(email.bcc) ? email.bcc : String(email.bcc).split(',').map(address => plain({ name: '', address: address.trim() }))) : [], subject: email.subject || '(No subject)', text: email.text || '', htmlContent: email.html || null, attachments: email.attachments || [], daysAgo: 0, vault: true, server: true, messageId: built.messageId, inReplyTo: email.inReplyTo || email.in_reply_to || null, references: email.references ? (Array.isArray(email.references) ? email.references : String(email.references).split(/\s+/)) : [] }, Date.now());
        sent.rawSource = sent.rawSource.replace(/Message-ID: .*\r?\n/i, `Message-ID: ${built.messageId}\r\n`); sent.rawSourceBase64 = btoa(unescape(encodeURIComponent(sent.rawSource)));
        messages.push(sent);
        emit('send-server-append-complete', { accountId: targetAccount, ok: true, uid, messageIdHeader: sent.messageId, verify: { existsBefore: uid - 1, existsAfter: uid, delta: 1, foundUid: uid } });
        emit('demo:state', { type: 'send', uid }); return { success: true, simulated: true, uid, messageId: sent.messageId };
      }
      case 'maildir_store': {
        let row = find({ accountId, mailbox, uid: args.uid });
        let parsed = null;
        if (args.rawSourceBase64) {
          try { parsed = parseMime(decodeURIComponent(escape(atob(args.rawSourceBase64)))); } catch { parsed = null; }
        }
        if (!row) {
          row = makeMessage({ accountId, mailbox, uid: args.uid, from: parsed?.from || plain({ name: 'Demo sender', address: 'demo@mailvault.demo' }), to: parsed?.to || null, cc: parsed?.cc || [], bcc: parsed?.bcc || [], subject: parsed?.subject || '(No subject)', text: parsed?.text || '', htmlContent: parsed?.html, attachments: parsed?.attachments || [], vault: true, server: false, messageId: parsed?.messageId || null }, Date.now());
          messages.push(row);
        }
        if (parsed) {
          row.from = parsed.from; row.to = parsed.to; row.cc = parsed.cc; row.bcc = parsed.bcc; row.subject = parsed.subject; row.text = parsed.text; row.html = parsed.html || row.html; row.attachments = parsed.attachments || row.attachments; row.hasAttachments = row.attachments.length > 0;
          row.date = parsed.date || row.date; row.internalDate = row.date; if (parsed.messageId) row.messageId = parsed.messageId;
          row.rawSourceBase64 = args.rawSourceBase64; try { row.rawSource = decodeURIComponent(escape(atob(args.rawSourceBase64))); } catch { /* keep prior bytes */ }
        }
        row.vaultPresent = true; row._origin = row._origin || 'local'; row.source = row.source || 'local'; row.serverAbsent = !row.serverPresent;
        if (args.flags) row.vaultFlags = [...args.flags];
        emit('demo:state', { type: (args.flags || []).includes('draft') || mailbox === 'Drafts' ? 'draft-saved' : 'archive', id: row.id }); return { success: true, simulated: true };
      }
      case 'maildir_exists': return !!find({ accountId, mailbox, uid: args.uid })?.vaultPresent;
      case 'maildir_list': {
        const requireFlag = args.requireFlag;
        return local(accountId, mailbox)
          .filter(row => !requireFlag || (row.vaultFlags || []).includes(requireFlag))
          .map(row => ({ uid: row.uid, flags: [...(row.vaultFlags || [])], isArchived: (row.vaultFlags || []).includes('archived') }));
      }
      // The vault registry's reads (production shape): uid sets ascending,
      // light rows with `snippet` and no body, flags off the vault name.
      case 'vault_uid_sets': {
        const rows = local(accountId, mailbox);
        const uids = pick => rows.filter(pick).map(row => row.uid).sort((a, b) => a - b);
        return { saved: uids(() => true), archived: uids(row => (row.vaultFlags || []).includes('archived')) };
      }
      case 'vault_light_rows': {
        const rows = args.uids == null ? local(accountId, mailbox).sort((a, b) => a.uid - b.uid) : args.uids.map(uid => find({ accountId, mailbox, uid })).filter(row => row?.vaultPresent);
        // Flags as parse_flags_from_filename gives them: the vault words and the IMAP names both.
        const imapNames = { seen: '\\Seen', flagged: '\\Flagged', replied: '\\Answered' };
        return rows.map(row => { const { text, html, ...rest } = header(row); const words = row.vaultFlags || []; return { ...rest, snippet: row.snippet || String(text || '').slice(0, 150), uid: row.uid, flags: [...words, ...words.map(word => imapNames[word]).filter(Boolean)], isArchived: words.includes('archived') }; });
      }
      case 'maildir_read': case 'maildir_read_light': { const row = find({ accountId, mailbox, uid: args.uid }); return row && row.vaultPresent ? clone(row) : null; }
      case 'maildir_read_light_batch': return (args.uids || []).map(uid => { const row = find({ accountId, mailbox, uid }); return row && row.vaultPresent ? header(row) : null; });
      case 'maildir_read_raw_source': { const row = find({ accountId, mailbox, uid: args.uid }); return row?.rawSourceBase64 || null; }
      case 'maildir_read_attachment': { const row = find({ accountId, mailbox, uid: args.uid }); return row?.attachments?.[args.attachmentIndex]?.content || null; }
      case 'maildir_read_attachments': { const row = find({ accountId, mailbox, uid: args.uid }); return (args.attachmentIndices || []).map(i => row?.attachments?.[i]?.content || null); }
      // The demo has no filesystem: the folder export degrades to the same
      // per-file browser download the single Download button uses.
      case 'export_attachments': {
        const row = find({ accountId, mailbox, uid: args.uid });
        const files = [];
        for (const index of args.indices || []) {
          const attachment = row?.attachments?.[index];
          if (!attachment?.content) continue;
          const filename = attachment.filename || attachment.name || 'mailvault-demo-attachment';
          if (typeof document !== 'undefined') {
            const bytes = Uint8Array.from(atob(String(attachment.content).replace(/^data:[^;]+;base64,/, '')), char => char.charCodeAt(0));
            downloadBrowserFile(filename, bytes, attachment.contentType || 'application/octet-stream');
          }
          files.push(filename);
        }
        return { dir: 'browser-downloads', files };
      }
      case 'cache_attachment': {
        const row = find({ accountId, mailbox, uid: args.uid });
        const attachment = row?.attachments?.[args.attachmentIndex];
        if (!attachment?.content) return null;
        const filename = attachment.filename || attachment.name || 'mailvault-demo-attachment';
        if (typeof document !== 'undefined') {
          const bytes = Uint8Array.from(atob(String(attachment.content).replace(/^data:[^;]+;base64,/, '')), char => char.charCodeAt(0));
          downloadBrowserFile(filename, bytes, attachment.contentType || 'application/octet-stream');
        }
        return `browser-downloads/${filename}`;
      }
      case 'cached_attachment_path': return null;
      case 'save_attachment_to': {
        if (typeof document !== 'undefined' && args.contentBase64) {
          try {
            const filename = String(args.destPath || 'mailvault-demo-download').split('/').pop();
            downloadBrowserFile(filename, Uint8Array.from(atob(args.contentBase64), char => char.charCodeAt(0)), args.contentType || 'application/octet-stream');
          } catch { /* browser download is best effort; report the simulated path below */ }
        }
        return args.destPath || null;
      }
      case 'maildir_set_flags': { const row = find({ accountId, mailbox, uid: args.uid }); if (row) row.vaultFlags = args.flags || row.vaultFlags || []; return null; }
      case 'maildir_delete': { const row = find({ accountId, mailbox, uid: args.uid }); if (row) row.vaultPresent = false; const draftCleanup = mailbox === 'Drafts' || row?.flags?.includes('draft') || row?.vaultFlags?.includes('draft'); emit('demo:state', { type: draftCleanup ? 'draft-deleted' : 'vault-delete', id: row?.id }); return { success: true, simulated: true }; }
      case 'maildir_delete_many': { const rows = (args.uids || []).map(uid => find({ accountId, mailbox, uid })).filter(Boolean); rows.forEach(row => { row.vaultPresent = false; }); emit('demo:state', { type: 'vault-delete-many' }); return { removed: rows.length, simulated: true }; }
      case 'maildir_clear_cache': return { success: true, simulated: true };
      case 'vault_rows': return (args.uids || []).map(uid => find({ accountId, mailbox, uid })).filter(row => row?.vaultPresent).map(row => ({ ...header(row), uid: row.uid, flags: row.vaultFlags || row.flags || [], isArchived: true }));
      case 'local_index_remove': return { removed: 1, simulated: true };
      case 'custody_status': return { available: true, error: null, path: null, simulated: true };
      case 'verify_archived_emails': {
        const uids = args.uids || []; const expected = args.expectedIds || {};
        const verified = uids.filter(uid => { const row = find({ accountId, mailbox, uid }); return !!row?.vaultPresent && (!expected[uid] || expected[uid] === row.messageId); });
        return { verified, missing: uids.filter(uid => !verified.includes(uid)), mismatched: [], simulated: true };
      }
      case 'bulk_delete_emails': {
        const uids = args.uids || []; const rows = uids.map(uid => find({ accountId, mailbox, uid })).filter(Boolean); rows.forEach(row => { row.serverPresent = false; row.serverAbsent = true; row.serverDeleted = true; });
        emit('bulk-operation-progress', { completed: rows.length, errors: 0, phase: 'delete', total: uids.length }); emit('demo:state', { type: 'bulk-delete' });
        return { success: true, deleted: rows.length, completed: rows.length, simulated: true };
      }
      case 'local_index_read': return JSON.stringify(local(accountId, mailbox).map(row => ({ ...header(row), uid: row.uid, source: row._origin || 'local', serverDeleted: row.serverDeleted, serverAbsent: row.serverAbsent })));
      case 'load_email_cache_meta': { const rows = visible(accountId, mailbox); return { totalEmails: rows.length, totalCached: rows.length, uidValidity: 1, uidNext: rows.reduce((max, row) => Math.max(max, row.uid), 0) + 1, highestModseq: rows.length + 1 }; }
      case 'load_email_cache_partial': { const rows = visible(accountId, mailbox).sort((a, b) => b.uid - a.uid); return JSON.stringify({ emails: rows.slice(0, args.limit || 500).map(header), totalEmails: rows.length }); }
      case 'load_email_cache': return JSON.stringify(visible(accountId, mailbox).map(header));
      case 'load_email_cache_by_uids': return (args.uids || []).map(uid => { const row = find({ accountId, mailbox, uid }); return row ? header(row) : null; }).filter(Boolean);
      case 'save_email_cache': case 'save_mailbox_cache': case 'clear_email_cache': case 'delete_mailbox_cache': return null;
      case 'load_mailbox_cache': return JSON.stringify({ mailboxes: accountMailboxes(accountId), fetchedAt: sessionNow, lastKnownGoodMailboxes: accountMailboxes(accountId), lastKnownGoodAt: sessionNow });
      case 'list_cached_uids': return { uids: local(accountId, mailbox).map(row => row.uid), changed: [] };
      case 'header_cache_month_histogram': {
        const counts = new Map();
        for (const row of local(accountId, mailbox)) {
          const d = new Date(row.date);
          if (Number.isNaN(d.getTime())) continue;
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
          counts.set(ym, (counts.get(ym) || 0) + 1);
        }
        return [...counts.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0)).map(([ym, count]) => ({ ym, count }));
      }
      case 'local_index_append': {
        const entries = typeof args.entriesJson === 'string' ? JSON.parse(args.entriesJson) : (args.entries || []);
        for (const entry of entries) {
          let row = find({ accountId, mailbox, uid: entry.uid });
          if (!row) {
            // An index write records metadata; it does not create a Maildir
            // file. Body creation belongs to maildir_store, so a stale index
            // update can never resurrect a deleted local message.
            row = makeMessage({ accountId, mailbox, uid: entry.uid, from: entry.from || plain({ name: 'Demo sender', address: 'demo@mailvault.demo' }), to: entry.to || null, subject: entry.subject || '(No subject)', text: entry.snippet || '', vault: false, server: false }, Date.now());
            messages.push(row);
          }
          const writable = ['uid', 'from', 'to', 'cc', 'bcc', 'subject', 'date', 'messageDate', 'receivedAt', 'sentAt', 'flags', 'has_attachments', 'message_id', 'in_reply_to', 'references', 'snippet', 'serverDeleted', 'serverAbsent'];
          for (const field of writable) if (Object.hasOwn(entry, field)) row[field] = entry[field];
          if (Object.hasOwn(entry, 'message_id')) row.messageId = entry.message_id;
          if (Object.hasOwn(entry, 'in_reply_to')) row.inReplyTo = entry.in_reply_to;
          if (Object.hasOwn(entry, 'has_attachments')) row.hasAttachments = entry.has_attachments;
          Object.assign(row, { _origin: entry.source || row._origin, source: entry.source || row.source || 'local', serverAbsent: !row.serverPresent });
        }
        return { appended: entries.length, simulated: true };
      }
      case 'maildir_storage_stats': return { totalMB: 0.16, totalBytes: 167000, emailCount: messages.filter(row => row.vaultPresent).length, vaultBytes: 167000, vaultCount: messages.filter(row => row.vaultPresent && (!args.accountId || row.accountId === args.accountId)).length, mailboxCount: new Set(messages.filter(row => row.vaultPresent).map(row => `${row.accountId}|${row.mailbox}`)).size };
      case 'check_network_connectivity': return true;
      case 'spellcheck_status': return { available: false, language: null };
      case 'get_client_info': return { version: '2.13.1-demo', platform: 'browser', simulated: true };
      case 'set_badge_count': case 'set_tray_accounts': case 'apply_menu_labels': case 'set_update_track':
      case 'set_text_scale': case 'zoom_window': case 'set_zoom_capture': return { success: true, simulated: true };
      case 'archive_emails': {
        const rows = (args.uids || []).map(uid => find({ accountId, mailbox, uid })).filter(Boolean);
        rows.forEach(row => { row.vaultPresent = true; row.vaultFlags = [...new Set([...(row.vaultFlags || []), 'archived'])]; row._origin = 'local'; });
        // Exercises the same painting path a real run does: an operation +
        // accountId/mailbox that match the caller's own args, and the last
        // uid this "run" stored (Task 3.3 N8 - the old stub never did either).
        emit('archive-progress', {
          completed: rows.length, errors: 0, total: rows.length, active: false,
          operation: 'archive', accountId, mailbox,
          lastUid: rows.length ? rows[rows.length - 1].uid : null,
        });
        return { success: true, simulated: true, completed: rows.length, total: rows.length };
      }
      case 'cancel_archive': return { success: true, simulated: true };
      case 'cancel_bulk_delete': return { cancelled: 0, simulated: true };
      case 'insights_begin_snapshot': {
        const rows = messages.filter(row => (args.accountIds || ACCOUNT_IDS).includes(row.accountId)); const id = `demo-snapshot-${++snapshotSeq}`; snapshots.set(id, rows); return { snapshotId: id, inventoryCount: rows.length, coverage: { status: 'ready', updatedAt: new Date().toISOString(), folders: [], warnings: { unknownDates: 0, fallbackDates: 0, uncertainIdentity: 0, unreadableFiles: 0 }, errors: [] } };
      }
      case 'insights_read_page': { const rows = snapshots.get(args.snapshotId) || []; return { rows: rows.map(insightsCopy), nextCursor: null, coverage: { status: 'ready', updatedAt: new Date().toISOString(), folders: [], warnings: { unknownDates: 0, fallbackDates: 0, uncertainIdentity: 0, unreadableFiles: 0 }, errors: [] } }; }
      case 'insights_release_snapshot': snapshots.delete(args.snapshotId); return null;
      case 'ping': return { pong: true, simulated: true };
      case 'net.probe': return true;
      case 'contacts_index.get': return Object.fromEntries(ACCOUNT_IDS.map(id => [id, []]));
      case 'load_graph_id_map': case 'graph_cache_mime': return {};
      case 'graph_list_folders': return { folders: clone(accountMailboxes(accountId)), simulated: true };
      case 'graph_list_messages': return { messages: visible(accountId, mailbox).map(header), total: visible(accountId, mailbox).length, simulated: true };
      case 'graph_get_message': { const row = find({ accountId, mailbox, uid: args.uid }); return row ? { message: clone(row), simulated: true } : null; }
      case 'graph_create_folder': return invoke('imap_create_mailbox', { ...args, path: args.path || args.name });
      case 'graph_delete_folder': return invoke('imap_delete_mailbox', args);
      case 'graph_move_folder': case 'graph_rename_folder': return invoke('imap_rename_mailbox', { ...args, from: args.from || args.source, to: args.to || args.target });
      case 'graph_move_emails': return invoke('imap_move_emails', { ...args, sourceMailbox: args.sourceMailbox || mailbox, targetMailbox: args.targetMailbox || args.destination });
      case 'graph_set_read': case 'graph_set_flagged': return { success: true, simulated: true };
      case 'graph_delete_message': return invoke('imap_delete_email', { ...args, mailbox, mode: 'trash' });
      case 'imap_disconnect': return { success: true, simulated: true };
      case 'imap_find_message_id': {
        const found = messages.filter(row => (!accountId || row.accountId === accountId) && row.messageId === args.messageId).map(row => ({ mailbox: row.mailbox, uid: row.uid }));
        return { messageId: args.messageId, found, searched: mailboxPaths(), failed: [], complete: true, simulated: true };
      }
      case 'prefetch_attachments': return { success: true, cached: 0, simulated: true };
      case 'read_dropped_files': return [];
      case 'resolve_email_settings': return { domain: args.domain || null, simulated: true };
      case 'get_folder_mappings': {
        const source = typeof args.sourceAccount === 'string' ? JSON.parse(args.sourceAccount) : (args.sourceAccount || {});
        const sourceId = source.id || source.accountId || ACCOUNT_IDS[0];
        return accountMailboxes(sourceId).map(folder => ({ source_path: folder.path, dest_path: folder.path, email_count: messages.filter(row => row.accountId === sourceId && row.mailbox === folder.path && row.serverPresent).length }));
      }
      case 'backup_purge_uids': return { removed: 0, queued: 0, simulated: true };
      case 'abd_summarize': case 'abd_start': return unsupported(command);
      // Run All Now's shell forwarder: the demo has no drive and no server.
      case 'cleanup_run_now': emit('cleanup-run', { state: 'done', ran: false, lastRun: null }); return { started: true, simulated: true };
      case 'abd_attach': return { attached: false, simulated: true };
      case 'backup_copy_uids': return { copied: [...(args.uids || [])], verified: [...(args.uids || [])], missing: [], mismatched: [], failed: [], simulated: true };
      case 'start_migration': {
        const source = typeof args.sourceAccount === 'string' ? JSON.parse(args.sourceAccount) : (args.sourceAccount || {});
        const destination = typeof args.destAccount === 'string' ? JSON.parse(args.destAccount) : (args.destAccount || {});
        const sourceId = source.id || source.accountId || ACCOUNT_IDS[0];
        const destinationId = destination.id || destination.accountId || ACCOUNT_IDS[1];
        const mappings = Array.isArray(args.folderMappings) && args.folderMappings.length ? args.folderMappings : [{ source_path: 'INBOX', dest_path: 'INBOX' }];
        let nextUid = Math.max(0, ...messages.filter(row => row.accountId === destinationId).map(row => Number(row.uid) || 0)) + 1;
        const folders = [];
        migratedCopies = [];
        let totalEmails = 0; let migratedEmails = 0; let skippedEmails = 0;
        for (const mapping of mappings) {
          const sourcePath = mapping.source_path || mapping.source || 'INBOX';
          const destPath = mapping.dest_path || mapping.destination || sourcePath;
          const sourceRows = messages.filter(row => row.accountId === sourceId && row.mailbox === sourcePath && (args.includeLocalArchive ? (row.serverPresent || row.vaultPresent) : row.serverPresent));
          let migrated = 0; let skipped = 0;
          // The review page's `?migration=partial`: this folder's copy stops.
          if (args.refusedFolder && sourcePath === args.refusedFolder) {
            totalEmails += sourceRows.length;
            folders.push({ source_path: sourcePath, dest_path: destPath, total: sourceRows.length, done: 0, migrated, skipped, failed: 0, status: 'failed' });
            continue;
          }
          if (!accountMailboxes(destinationId).some(folder => folder.path === destPath)) {
            if (!accountMailboxAdds.has(destinationId)) accountMailboxAdds.set(destinationId, []);
            accountMailboxAdds.get(destinationId).push({ path: destPath, name: destPath.split('/').pop(), delimiter: '/', flags: [] });
          }
          for (const sourceRow of sourceRows) {
            totalEmails += 1;
            const duplicate = messages.find(row => row.accountId === destinationId && row.mailbox === destPath && row.messageId === sourceRow.messageId);
            if (duplicate) { skipped += 1; skippedEmails += 1; continue; }
            const copied = makeMessage({ accountId: destinationId, mailbox: destPath, uid: nextUid++, from: clone(sourceRow.from), to: clone(sourceRow.to), cc: clone(sourceRow.cc), bcc: clone(sourceRow.bcc), subject: sourceRow.subject, text: sourceRow.text, htmlContent: sourceRow.html, vault: true, server: true, attachments: clone(sourceRow.attachments || []), threadId: sourceRow.threadId, inReplyTo: sourceRow.inReplyTo, references: clone(sourceRow.references || []), messageId: sourceRow.messageId }, sessionNow);
            Object.assign(copied, { date: sourceRow.date, internalDate: sourceRow.internalDate || sourceRow.date, flags: [...(sourceRow.flags || [])], vaultFlags: [...new Set(['archived', ...(sourceRow.vaultFlags || []).filter(flag => flag !== 'archived')])], rawSource: sourceRow.rawSource, rawSourceBase64: sourceRow.rawSourceBase64 });
            messages.push(copied);
            migratedCopies.push(copied);
            migrated += 1; migratedEmails += 1;
          }
          folders.push({ source_path: sourcePath, dest_path: destPath, total: sourceRows.length, done: sourceRows.length, migrated, skipped, failed: 0, status: 'completed' });
        }
        const failed = folders.filter(folder => folder.status === 'failed').length;
        migrationState = { status: failed ? 'failed' : 'completed', progress: 1, source_email: source.email || ACCOUNTS.find(row => row.id === sourceId)?.email, dest_email: destination.email || ACCOUNTS.find(row => row.id === destinationId)?.email, total_folders: mappings.length, migrated_folders: mappings.length - failed, total_emails: totalEmails, migrated_emails: migratedEmails, skipped_emails: skippedEmails, failed_emails: 0, elapsed_seconds: 1, folders, simulated: true };
        emit('migration-progress', migrationState); emit('demo:state', { type: 'migration' });
        return migrationState;
      }
      case 'cancel_migration': migrationState = { ...(migrationState || {}), status: 'cancelled', simulated: true }; emit('migration-progress', migrationState); return migrationState;
      case 'pause_migration': migrationState = { ...(migrationState || {}), status: 'paused', simulated: true }; emit('migration-progress', migrationState); return migrationState;
      case 'resume_migration': migrationState = { ...(migrationState || {}), status: 'completed', progress: 1, ...(migrationState?.folders ? { folders: migrationState.folders.map(folder => ({ ...folder, status: 'completed' })) } : {}), simulated: true }; emit('migration-progress', migrationState); return migrationState;
      case 'count_migration_folders': {
        const source = typeof args.sourceAccount === 'string' ? JSON.parse(args.sourceAccount) : (args.sourceAccount || {});
        const sourceId = source.id || source.accountId || ACCOUNT_IDS[0];
        const mappings = Array.isArray(args.folderMappings) ? args.folderMappings : [];
        const sourceRows = messages.filter(row => row.accountId === sourceId && row.serverPresent);
        const folders = mappings.map(mapping => ({ path: mapping.source_path, count: sourceRows.filter(row => row.mailbox === mapping.source_path).length }));
        folders.forEach(folder => emit('migration-folder-count', { folder_path: folder.path, count: folder.count, counting: false }));
        return { total: mappings.length, folders, simulated: true };
      }
      case 'start_restore': {
        const account = typeof args.account === 'string' ? JSON.parse(args.account) : (args.account || {});
        const restoreAccountId = args.accountId || account.id || account.accountId || ACCOUNT_IDS[0];
        const folders = new Set(Array.isArray(args.folders) ? args.folders : []);
        const candidates = messages.filter(row => row.accountId === restoreAccountId && row.vaultPresent && !row.serverPresent && (!folders.size || folders.has(row.mailbox)));
        candidates.forEach(row => { row.serverPresent = true; row.serverAbsent = false; row.serverDeleted = false; });
        const progress = { account_id: restoreAccountId, email: account.email || ACCOUNTS.find(row => row.id === restoreAccountId)?.email, total_emails: candidates.length, uploaded_emails: candidates.length, skipped_emails: 0, failed_emails: 0, current_folder: null, folder_progress: `${candidates.length}/${candidates.length}`, status: 'running', simulated: true };
        emit('restore-progress', progress);
        const done = { ...progress, status: 'completed' };
        setTimeout(() => emit('restore-progress', done), 60);
        emit('demo:state', { type: 'restore' });
        return { ...done, restored: candidates.length };
      }
      case 'cancel_restore': return { status: 'cancelled', simulated: true };
      case 'vault_inspect_folder': return { kind: 'empty', path: args.path, simulated: true };
      case 'vault_adopt': case 'vault_move_to': case 'vault_move_to_default': return { status: 'ready', displayPath: 'Browser demo vault', platform: 'browser', simulated: true };
      case 'vault_rename_mailbox': return { success: true, simulated: true };
      case 'vault_reset': messages.forEach(row => { row.vaultPresent = false; }); emit('demo:state', { type: 'vault-reset' }); return { success: true, simulated: true };
      case 'export_backup': {
        const rows = messages.filter(row => row.vaultPresent && (!args.archivedOnly || row.vaultPresent));
        const payload = JSON.stringify({ format: 'mailvault-browser-demo', accounts: ACCOUNTS.map(row => ({ id: row.id, email: row.email })), messages: rows.map(row => ({ ...header(row), rawSourceBase64: row.rawSourceBase64 })) }, null, 2);
        downloadBrowserFile('mailvault-demo-backup.json', payload, 'application/json');
        emit('export-progress', { total: rows.length, completed: rows.length, active: false }); emit('demo:state', { type: 'export' });
        return { success: true, emailCount: rows.length, accountCount: new Set(rows.map(row => row.accountId)).size, simulated: true, format: 'json' };
      }
      case 'import_backup': {
        const target = ACCOUNT_IDS[0];
        const uid = Math.max(0, ...messages.filter(row => row.accountId === target).map(row => row.uid)) + 1;
        messages.push(makeMessage({ accountId: target, mailbox: 'Archive', uid, from: plain({ name: 'MailVault demo', address: 'demo@mailvault.demo' }), subject: 'Imported sample archive', text: 'This fictional message was restored from the browser demo backup.', vault: true, server: false }, sessionNow));
        emit('import-progress', { total: 1, completed: 1, active: false }); emit('demo:state', { type: 'import' });
        return { success: true, emailCount: 1, accountCount: 1, newAccounts: [], complete: true, simulated: true };
      }
      case 'export_mbox_all': {
        const rows = messages.filter(row => row.vaultPresent);
        const mbox = rows.map(row => `From ${row.from?.address || 'demo@mailvault.demo'} ${row.date}\n${row.rawSource || ''}\n`).join('\n');
        downloadBrowserFile('mailvault-demo-export.mbox', mbox, 'application/mbox');
        emit('mbox-export-progress', { total: rows.length, completed: rows.length, active: false }); emit('demo:state', { type: 'export' });
        return { success: true, emailCount: rows.length, accountCount: new Set(rows.map(row => row.accountId)).size, simulated: true };
      }
      // The sample file carries no Takeout labels, so the dialog offers one folder.
      case 'mbox_probe': return { bytes: 2048, hasLabels: false, foldersKnown: true, sampledMessages: 1, simulated: true };
      case 'import_mbox': {
        const target = args.accountId || ACCOUNT_IDS[0];
        if (args.mode === 'server') {
          // The daemon's refusals: one upload per account, and a file with a
          // journal is resumed or discarded, never started twice.
          const mine = [...uploads.values()].filter(job => job.accountId === target);
          const running = mine.find(job => job.state !== 'cancelled');
          if (running) throw new Error(`E_MBOX_UPLOAD_RUNNING: ${running.jobId}`);
          const kept = mine.find(job => job.sourcePath === args.sourcePath);
          if (kept) throw new Error(`E_MBOX_UPLOAD_RESUMABLE: ${kept.jobId}`);
          const job = { jobId: `demo-upload-${uploadSeq += 1}`, accountId: target, sourcePath: args.sourcePath, mailbox: (args.useLabels && args.fallbackMailbox) || args.mailbox || 'INBOX', state: 'running', step: 0, uploaded: 0, timer: null };
          uploads.set(job.jobId, job);
          emit('mbox-import-progress', uploadView(job));
          uploadTick(job);
          return { jobId: job.jobId, started: true };
        }
        if (args.mode === 'folder') {
          // A new folder of the day, " 2", " 3"... on a clash, as the daemon names it.
          const day = new Date(sessionNow).toISOString().slice(0, 10);
          const taken = new Set((localFolders.get(target) || []).map(folder => folder.name));
          let n = 1;
          while (taken.has(n === 1 ? `MBOX import ${day}` : `MBOX import ${day} ${n}`)) n += 1;
          const name = n === 1 ? `MBOX import ${day}` : `MBOX import ${day} ${n}`;
          const folder = { name, dir: name.replace(/ /g, '_'), kind: 'import', created: sessionNow + n, source: 'mailvault-demo.mbox' };
          localFolders.set(target, [...(localFolders.get(target) || []), folder]);
          messages.push(makeMessage({ accountId: target, mailbox: name, uid: 1, from: plain({ name: 'MBOX sample', address: 'imported@mailvault.demo' }), subject: 'Imported sample MBOX message', text: 'This fictional message demonstrates an MBOX import into its own folder in the browser.', vault: true, server: false, messageId: `<demo-import-${target}-${folder.dir}@mailvault.demo>` }, sessionNow));
          emit('mbox-import-progress', { total: 1, completed: 1, active: false }); emit('demo:state', { type: 'import' });
          return { success: true, emailCount: 1, skippedCount: 0, accountId: target, mailbox: name, folders: [{ mailbox: name, imported: 1, skipped: 0 }], foldersKnown: false, folder: { name, dir: folder.dir }, simulated: true };
        }
        const targetMailbox = (args.useLabels && args.fallbackMailbox) || args.mailbox || 'INBOX';
        const uid = Math.max(0, ...messages.filter(row => row.accountId === target).map(row => row.uid)) + 1;
        messages.push(makeMessage({ accountId: target, mailbox: targetMailbox, uid, from: plain({ name: 'MBOX sample', address: 'imported@mailvault.demo' }), subject: 'Imported sample MBOX message', text: 'This fictional message demonstrates an MBOX import in the browser.', vault: true, server: false }, sessionNow));
        emit('mbox-import-progress', { total: 1, completed: 1, active: false }); emit('demo:state', { type: 'import' });
        return { success: true, emailCount: 1, skippedCount: 0, accountId: target, mailbox: targetMailbox, folders: [{ mailbox: targetMailbox, imported: 1, skipped: 0 }], foldersKnown: !!args.useLabels, simulated: true };
      }
      case 'mbox_upload_status': {
        const all = [...uploads.values()];
        return { jobs: [...all.filter(job => job.state !== 'cancelled').map(job => ({ ...uploadView(job), live: true })), ...all.filter(job => job.state === 'cancelled').map(job => ({ ...uploadView(job), live: false, updatedAt: sessionNow }))] };
      }
      case 'mbox_upload_pause': {
        const job = uploadJob(args.jobId);
        if (job.state === 'running') { stopUpload(job); job.state = 'paused'; emit('mbox-import-progress', uploadView(job)); }
        return { jobId: job.jobId, paused: true };
      }
      case 'mbox_upload_resume': {
        const job = uploadJob(args.jobId);
        if (job.state === 'running') return { jobId: job.jobId, resumed: true, restarted: false };
        const running = [...uploads.values()].find(other => other !== job && other.accountId === job.accountId && other.state !== 'cancelled');
        if (running) throw new Error(`E_MBOX_UPLOAD_RUNNING: ${running.jobId}`);
        job.state = 'running';
        emit('mbox-import-progress', uploadView(job));
        uploadTick(job);
        return { jobId: job.jobId, resumed: true, restarted: false };
      }
      case 'mbox_upload_cancel': {
        const job = uploadJob(args.jobId);
        if (job.state !== 'cancelled') { stopUpload(job); job.state = 'cancelled'; emit('mbox-import-progress', uploadView(job)); }
        return { jobId: job.jobId, cancelled: true };
      }
      case 'mbox_upload_discard': {
        const job = uploadJob(args.jobId);
        stopUpload(job);
        uploads.delete(job.jobId);
        // As the daemon: a live run's last event, else (a journal alone) a bare one naming the job.
        const kept = job.state === 'cancelled';
        job.state = 'discarded';
        emit('mbox-import-progress', kept ? { mode: 'server', jobId: job.jobId, state: 'discarded', active: false } : uploadView(job));
        return { jobId: job.jobId, discarded: true };
      }
      case 'folder_move.plan': return planFolderMove(args);
      case 'folder_move.start': {
        const plan = planFolderMove(args);
        if (plan.refusal) throw new Error(plan.refusal);
        // One live move per account, as source or destination.
        const running = [...folderMoves.values()].find(job => job.state !== 'cancelled' && [job.src, job.dst].some(id => id === args.sourceAccountId || id === args.destAccountId));
        if (running) throw new Error(`E_FOLDER_MOVE_RUNNING: ${running.jobId}`);
        const job = { jobId: `demo-folder-move-${folderMoveSeq += 1}`, src: args.sourceAccountId, dst: args.destAccountId, root: args.sourcePath, destPath: args.destPath || null, plan, state: 'running', total: 0, copied: 0, skipped: 0, created: 0, retiredTo: null, timer: null };
        folderMoves.set(job.jobId, job);
        runFolderMove(job);
        return { jobId: job.jobId };
      }
      case 'folder_move.status': {
        const all = [...folderMoves.values()];
        return { jobs: [...all.filter(job => job.state !== 'cancelled').map(job => ({ ...folderMoveView(job, true), live: true })), ...all.filter(job => job.state === 'cancelled').map(job => ({ ...folderMoveView(job, false), live: false, updatedAt: sessionNow }))] };
      }
      case 'folder_move.pause': {
        const job = folderMoveJob(args.jobId);
        if (job.state === 'running') { stopFolderMove(job); job.state = 'paused'; emit('folder-move-progress', folderMoveView(job, true)); }
        return { jobId: job.jobId, paused: true };
      }
      case 'folder_move.resume': {
        const job = folderMoveJob(args.jobId);
        if (job.state !== 'running') runFolderMove(job);
        return { jobId: job.jobId, resumed: true };
      }
      case 'folder_move.cancel': {
        const job = folderMoveJob(args.jobId);
        if (job.state !== 'cancelled') { stopFolderMove(job); job.state = 'cancelled'; emit('folder-move-progress', folderMoveView(job, false)); }
        return { jobId: job.jobId, cancelled: true };
      }
      case 'folder_move.discard': {
        const job = folderMoveJob(args.jobId);
        stopFolderMove(job);
        folderMoves.delete(job.jobId);
        job.state = 'discarded';
        emit('folder-move-progress', folderMoveView(job, false));
        return { jobId: job.jobId, discarded: true };
      }
      // No Outlook or Thunderbird lives in the browser: the dialog's file pick
      // hands back a sample path (demo/tauri-dialog.js) and the scan reads it
      // as one small store.
      case 'mail_import_discover': return { candidates: [], thunderbirdRoots: [], outlookDirs: [], simulated: true };
      case 'mail_import_scan': {
        const path = String(args.sourcePath || '');
        const ext = (path.match(/\.(pst|ost|olm)$/i) || [])[1]?.toLowerCase();
        if (!ext && !path.startsWith('browser-')) throw new Error(`E_MAIL_IMPORT_UNKNOWN_FORMAT: ${path}`);
        return {
          kind: ext || 'thunderbirdProfile', accounts: [],
          folders: [{ path: ['Inbox'], role: 'inbox', count: 1, account: null }, { path: ['Inbox', 'Projects'], role: null, count: 0, account: null }],
          total: 1, simulated: true,
        };
      }
      case 'mail_import_start': {
        const target = args.accountId || ACCOUNT_IDS[0];
        const running = [...mailImports.values()].find(job => job.accountId === target && job.timer);
        if (running) throw new Error(`E_MAIL_IMPORT_RUNNING: ${running.jobId}`);
        const job = { jobId: `demo-mail-import-${mailImportSeq += 1}`, accountId: target, mode: args.mode, fallback: args.fallbackMailbox || 'INBOX', timer: null };
        const view = (active) => ({ jobId: job.jobId, accountId: target, active, foldersDone: active ? 0 : 2, foldersTotal: 2, completed: active ? 0 : 1, total: 1, skippedCount: 0, failedCount: 0, skippedNonMail: 0, currentFolder: 'Inbox' });
        mailImports.set(job.jobId, job);
        emit('mail-import-progress', view(true));
        job.timer = setTimeout(() => {
          job.timer = null;
          const sample = (mailbox, uid) => messages.push(makeMessage({ accountId: target, mailbox, uid, from: plain({ name: 'Outlook sample', address: 'imported@mailvault.demo' }), subject: 'Imported sample Outlook message', text: 'This fictional message demonstrates an Outlook or Thunderbird import in the browser.', vault: true, server: false, messageId: `<${job.jobId}@mailvault.demo>` }, sessionNow));
          let rootFolder = null;
          if (job.mode === 'folders') {
            const day = new Date(sessionNow).toISOString().slice(0, 10);
            const taken = new Set((localFolders.get(target) || []).map(folder => folder.name));
            let n = 1;
            while (taken.has(n === 1 ? `Outlook ${day}` : `Outlook ${day} ${n}`)) n += 1;
            const root = n === 1 ? `Outlook ${day}` : `Outlook ${day} ${n}`;
            const made = [[root, null], [`${root}/Inbox`, root], [`${root}/Inbox/Projects`, `${root}/Inbox`]]
              .map(([name, parent], i) => ({ name, dir: name.replace(/[ /]/g, '_'), kind: 'import', created: sessionNow + i, source: 'Outlook.pst', ...(parent ? { parent } : {}) }));
            localFolders.set(target, [...(localFolders.get(target) || []), ...made]);
            sample(`${root}/Inbox`, 1);
            rootFolder = { name: root, dir: made[0].dir };
          } else {
            sample(job.fallback, Math.max(0, ...messages.filter(row => row.accountId === target).map(row => row.uid)) + 1);
          }
          emit('mail-import-progress', { ...view(false), cancelled: false, result: { imported: 1, skipped: 0, failed: 0, skippedNonMail: 0, expunged: 0, folders: [{ mailbox: rootFolder ? `${rootFolder.name}/Inbox` : job.fallback, imported: 1, skipped: 0 }], ...(rootFolder ? { rootFolder } : {}) } });
          emit('demo:state', { type: 'import' });
        }, 900);
        return { jobId: job.jobId };
      }
      case 'mail_import_status': return { jobs: [] };
      case 'mail_import_cancel': {
        const job = mailImports.get(args.jobId);
        if (!job) throw new Error(`E_MAIL_IMPORT_NOT_FOUND: ${args.jobId}`);
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
          emit('mail-import-progress', { jobId: job.jobId, accountId: job.accountId, active: false, foldersDone: 0, foldersTotal: 2, completed: 0, total: 1, skippedCount: 0, failedCount: 0, skippedNonMail: 0, currentFolder: '', cancelled: true, result: { imported: 0, skipped: 0, failed: 0, skippedNonMail: 0, expunged: 0, folders: [] } });
        }
        return { jobId: job.jobId, cancelled: true };
      }
      case 'list_local_folders': return clone(localFolders.get(args.accountId) || []);
      case 'delete_local_folder': {
        const folders = localFolders.get(args.accountId) || [];
        const folder = folders.find(item => item.name === args.name || item.dir === args.name);
        if (!folder) throw new Error(`E_NOT_LOCAL_FOLDER: ${args.name} is not a local folder`);
        // A nested folder (an Outlook or Thunderbird import tree) goes with its subfolders.
        const gone = folders.filter(item => item === folder || item.name.startsWith(`${folder.name}/`));
        const rows = gone.flatMap(item => local(args.accountId, item.name));
        rows.forEach(row => { row.vaultPresent = false; });
        localFolders.set(args.accountId, folders.filter(item => !gone.includes(item)));
        emit('demo:state', { type: 'vault-delete-many' });
        return { dir: folder.dir, deleted: rows.length };
      }
      case 'install_pending_update': return unsupported(command);
      case 'fetch_remote_asset': return unsupported(command);
      case 'pgp.list_keys': return { keys: [] };
      case 'pgp.import_key': case 'pgp.remove_key': return unsupported(command);
      case 'smime.list': return { identities: [], contacts: [], issuers: [], prefs: {} };
      case 'smime.withdrawn': return { state: 'off' };
      case 'smime.check': return { canSign: false, canEncrypt: false, missing: args.to || [] };
      case 'smime.import_identity': case 'smime.remove_identity': case 'smime.import_contact': case 'smime.remove_contact': case 'smime.trust_issuer': case 'smime.distrust_issuer': case 'smime.set_prefs': return unsupported(command);
      case 'open_file': case 'open_email_window': return unsupported(command);
      case 'oauth2_google_clients': return { mailvault: false, default: 'thunderbird' };
      case 'oauth2_microsoft_personal': return { personal: false };
      case 'credentials.get': return invoke('get_credentials');
      case 'credentials.save': case 'credentials.update': case 'credentials.delete': return unsupported(command);
      case 'accounts.add': case 'accounts.update': case 'accounts.save': throw new Error('errors.daemonOutdated');
      case 'accounts.list': return { accounts: clone(accountList), version: accountsVersion };
      case 'accounts.get': return { account: clone(accountList.find(a => a.id === args.id) || null), version: accountsVersion };
      case 'accounts.remove_local': {
        if (typeof args.accountId !== 'string' || !args.accountId) throw new Error('errors.accountsInvalid');
        const before = accountList.length;
        accountList = accountList.filter(account => account.id !== args.accountId);
        if (accountList.length !== before) {
          accountsVersion += 1;
          emit('demo:state', { type: 'accounts' });
        }
        return { outcome: 'complete', accountId: args.accountId };
      }
      case 'accounts.put': case 'accounts.reorder': case 'accounts.replace_all': {
        const strip = ({ password, oauth2AccessToken, oauth2RefreshToken, ...rest }) => rest;
        const entries = (args.entries || (args.entry ? [args.entry] : [])).map(strip);
        const before = JSON.stringify(accountList);
        if (command === 'accounts.put') {
          for (const entry of entries) {
            const at = accountList.findIndex(a => a.id === entry.id);
            if (at >= 0 && !args.ifAbsent) accountList[at] = { ...accountList[at], ...entry };
            else if (at < 0) accountList.push(entry);
          }
        } else if (command === 'accounts.reorder') {
          const ids = args.ids || [];
          accountList = [...ids.map(id => accountList.find(a => a.id === id)).filter(Boolean), ...accountList.filter(a => !ids.includes(a.id))];
        } else {
          const retained = new Set(entries.map(entry => entry.id));
          if (accountList.some(account => !retained.has(account.id))) throw new Error('errors.accountsInvalid');
          accountList = entries;
        }
        const changed = JSON.stringify(accountList) !== before;
        if (changed) { accountsVersion += 1; emit('demo:state', { type: 'accounts' }); }
        return { version: accountsVersion, changed: changed ? entries.map(e => e.id).concat(args.ids || []) : [] };
      }
      case 'oauth2_auth_url': case 'oauth2_exchange': case 'oauth2_refresh': case 'imap_test_connection': case 'smtp_test_connection': return unsupported(command);
      // The browser demo has no index: searchLocalEmails falls back to its scan.
      case 'vault_search': return { available: false };
      case 'search_index_status': return { available: false, state: 'unavailable', firstPassDone: false, indexed: 0, total: 0, sizeBytes: 0, complete: false };
      case 'search_index_configure': return null;
      case 'search_index_rebuild': return null;
      case 'search_index_destroy': return { ok: true };
      default: return unsupported(command);
    }
    return null;
  };

  return {
    accounts: clone(ACCOUNTS),
    snapshot: () => ({ accounts: clone(ACCOUNTS), mailboxes: clone(MAILBOXES), messages: clone(messages).map(row => ({ ...row, custody: row.serverPresent && row.vaultPresent ? 'both' : row.serverPresent ? 'server' : 'local-only' })) }),
    exportState,
    restoreState,
    invoke,
    on: (event, callback) => { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(callback); return () => listeners.get(event)?.delete(callback); },
    reset: () => { lessons.clear(); uploads.forEach(stopUpload); uploads.clear(); folderMoves.forEach(stopFolderMove); folderMoves.clear(); messages = seeded(); mailboxList = seededMailboxes(); accountMailboxAdds.clear(); localFolders.clear(); settings = clone(initialSettings); journal.length = 0; pendingOperation = null; activeBulk = null; bulkAdmissions.clear(); migrationState = null; snapshots.clear(); draftRecords.clear(); insightsModels.clear(); timeCapsules.clear(); capsuleInitialized.clear(); builtMimes.clear(); learning.clear(); classificationOverrides.clear(); externalBackupPath = null; accountList = seedAccountList(); syncTickets.clear(); syncTicket = 0; emit('demo:state', { type: 'reset' }); },
    DemoUnsupportedError,
  };
}

export { ACCOUNTS, ACCOUNT_IDS, MAILBOXES, DemoUnsupportedError };
