import { senderMatches } from '../../utils/queryGroups.js';
// The app already parsed operators and resolved folder scope. Search the
// fictional mailbox snapshot synchronously and publish one terminal frame.
export function searchDemoMail(messages, request) {
  const started = performance.now();
  const targets = new Map(request.targets.map(target => [target.accountId, target]));
  const rows = [];
  let serverSearched = 0, localSearched = 0;
  const contains = (text, term) => !term || text.toLowerCase().includes(term.toLowerCase());
  for (const message of messages) {
    const target = targets.get(message.accountId);
    if (!target) continue;
    const inScope = !target.localMailboxes || target.localMailboxes.includes(message.mailbox);
    const local = request.location !== 'server' && message.vaultPresent && inScope;
    // Demo accounts have no real server credentials. Reuse the resolved folder
    // scope when the native request omitted its server lane for that reason.
    const server = request.location !== 'local' && message.serverPresent &&
      (target.account ? target.serverMailboxes.includes(message.mailbox) : inScope);
    if (!server && !local) continue;
    if (server) serverSearched++;
    if (local) localSearched++;
    const {from, to, subject, text, flags, date} = message;
    const sender = [from?.name, from?.address].join(' ');
    const recipients = to.map(person => [person.name, person.address].join(' ')).join(' ');
    const body = [sender, recipients, subject, text].join(' ');
    const time = Date.parse(date) / 1000;
    if (!senderMatches(request.sender,sender) || !contains(recipients,request.to) ||
        !contains(subject,request.subject) || !contains(body,request.query) ||
        request.exclude?.some(word => contains(body,word)) ||
        (request.unread && flags.includes('\\Seen')) ||
        (request.starred && !flags.includes('\\Flagged')) ||
        (request.hasAttachments && !message.hasAttachments) ||
        (request.dateFrom != null && time < request.dateFrom) ||
        (request.dateTo != null && time > request.dateTo)) continue;
    rows.push({...message, source:local ? 'local' : 'server-search', isArchived:message.vaultPresent});
  }
  const elapsed = Math.round(performance.now()-started);
  return {searchId:request.searchId, sequence:1, terminal:true, rows,
    ...(request.location !== 'server' && {localMs:elapsed,localSearched}),
    ...(request.location !== 'local' && {serverMs:elapsed,serverSearched})};
}
