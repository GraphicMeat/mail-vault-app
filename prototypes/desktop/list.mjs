// Approval build only: fake move UIDs, partial page fixtures and review links.
import { patch } from './patch.mjs';

export default {
  name: 'desktop-list',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('/src/services/workflows/messageMutations.js')) {
      // The local adapter reconnects a vault copy under its original UID.
      // Only unhide the exact keys the move back actually returned.
      const undo = 'await api.moveEmails(r.account, dst, r.to, r.from);';
      if (!code.includes(undo)) this.error('The move undo path changed.');
      return code.replace(
        undo,
        `
        const restored = await api.moveEmails(r.account, dst, r.to, r.from);
        if (restored?.simulated && restored.newUids?.length) {
          const srcUids = r.srcUids.filter(uid => restored.newUids.includes(uid));
          if (srcUids.length) _liftTombstones(useMailStore, { ...r, srcUids });
        }`,
      );
    }
    if (id.endsWith('/src/demo/backend.js')) {
      // Undo returns the UID at the destination. A vault copy already there
      // keeps its UID. A newly moved row needs a free UID in that mailbox,
      // even when its Trash UID happens to match a different message.
      const start = code.indexOf("case 'imap_move_emails':");
      const end = code.indexOf("emit('demo:state', { type: 'move' });", start);
      if (start < 0 || end < 0) this.error('The sample move workflow changed.');
      const move = patch(
        code.slice(start, end),
        id,
        [
          'const existingLocal =',
          `
          const nextUid = Math.max(0, ...messages.filter(m => m.accountId === accountId &&
            m.mailbox === args.targetMailbox).map(m => Number(m.uid) || 0)) + 1;
          const existingLocal =`,
        ],
        [
          'messages = messages.filter(item => item !== row);',
          `
          messages = messages.filter(item => item !== row);
          newUids.push(existingLocal.uid);
          continue;`,
        ],
        ['const moved = { ...row,', 'const moved = { ...row, uid: nextUid,'],
        ['row.mailbox = args.targetMailbox;', 'row.uid = nextUid; row.mailbox = args.targetMailbox;'],
        ['${args.targetMailbox}-${row.uid}', '${args.targetMailbox}-${nextUid}', 'all'],
        ['newUids.push(row.uid);', 'newUids.push(nextUid);'],
      );
      return code.slice(0, start) + move + code.slice(end);
    }
    if (id.endsWith('/src/components/EmailList.jsx')) {
      return patch(
        code,
        id,
        [
          'const [datesOpen, setDatesOpen] = useState(false);',
          "const [datesOpen, setDatesOpen] = useState(() => new URLSearchParams(location.search).get('panel') === 'dates');",
        ],
        [
          'const loadedMessages = useMessageListStore(s => s.sortedEmails);',
          `
          const mailboxRows = useMessageListStore(s => s.sortedEmails);
          const [pageSize, setPageSize] = useState(() => Number(new URLSearchParams(location.search).get('loaded')));
          const loadedMessages = useMemo(() => pageSize > 0 ? mailboxRows.slice(0, pageSize) : mailboxRows,
            [mailboxRows, pageSize]);`,
        ],
        ["Math.max(loaded, viewMode === 'local'", "Math.max(mailboxRows.length, viewMode === 'local'"],
        ['extra, setExtra, hits', 'extra, setExtra, hits, pageSize'],
        [
          /onLoadMore=\{!searchActive && !isExplorer[^}]*\}/,
          'onLoadMore={!searchActive && mailboxRows.length > loaded ? () => setPageSize(0) : null}',
        ],
      );
    }
    if (id.endsWith('/src/ui/mail/ListActions.jsx')) {
      return patch(code, id, ['  hits,', '  hits, pageSize,'], ['            hits,', '            hits, pageSize,']);
    }
    if (id.endsWith('/src/ui/mail/DateSelection.jsx')) {
      return patch(code, id, ["t('explorer.loadMore')", "deskText('Load all {count}', { count: total })"]);
    }
    if (id.endsWith('/src/ui/mail/ListTools.jsx')) {
      const start = code.indexOf('function DeskFilters(');
      if (start < 0) this.error('The filter sheet changed.');
      return (
        code.slice(0, start) +
        patch(
          code.slice(start),
          id,
          [
            'const [open, setOpen] = useState(false);',
            "const [open, setOpen] = useState(() => new URLSearchParams(location.search).get('panel') === 'filters');",
          ],
          [
            'matching(rows, draft)',
            'matching(!searchActive && props.pageSize > 0 ? rows.slice(0, props.pageSize) : rows, draft)',
          ],
        )
      );
    }
  },
};
