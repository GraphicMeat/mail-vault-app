# Metadata

Part of [architecture.md](../architecture.md), which maps every area.

### The metadata layer (tags, and the fields and views to come)

Tags, custom field values and saved-view definitions are user-authored, so they
live in `app.db` (schema v2: `tags`, `tag_assignments`, `fields`,
`field_values`, `views`) and never in `<vault>/search_index/index.db`. That
index is rebuildable by design — the daemon worker may delete and rebuild it —
so anything a person typed would be lost with it. Nothing in this layer touches
an `.eml`, a server flag or an IMAP keyword: a tag is local, and works the same
on a provider with no label support.

Assignments are keyed by `app_db::identity::msg_key`: the `Message-ID` where
the message has one, and `u:<vault_dir>:<uid>` only where it does not. The old
`[accountId, mailbox, uid]` key (`localMailLabelKey`, and `emailKey` for the
render cache) does not survive a move — an IMAP uid is per-mailbox — nor a
Graph resync, where vault files are named by listing position. Two copies of
one message in two folders share a key, which is what "a tag is independent of
the folder" means.

The app computes no keys. It sends what its rows carry (account, mailbox, uid,
`Message-ID` when present) and the daemon derives the key, so the rule has one
home. The frontend's `tagStore.byRow` is a render cache for the rows on screen,
refetched per page, and deliberately keyed by something unstable.

`tags.migrate_legacy` re-keys the old settings-file labels. The app reads its
own `frontend-settings.json` and hands the rows over — the daemon never opens
that file — and the daemon refuses the whole migration while its index cannot
place an assignment for an account, because the app clears its legacy store on
a success reply.

### Custom fields

A field is a definition (`fields`) plus a value per message (`field_values`),
both in `app.db`, both keyed by `identity::msg_key`. `scope` is an account id,
or `*` for every account; values are always per account, because the same
message in two accounts is two messages to the person reading it. Sharing a
field is a scope change on the same row, never a copy, so the values already
given stay attached; copying a schema to another account makes new fields and
leaves the answers behind.

Two rules worth keeping: editing a field is an `UPDATE`, never
`INSERT OR REPLACE` — this store enforces foreign keys, so a REPLACE would
delete the row and cascade every value away — and clearing a value deletes the
row rather than storing a null, so "no answer" and "answered nothing" cannot
read the same to a filter. `fields.set` refuses a payload with no `value` key
at all: forgetting an answer has to be asked for. `fields.save` keeps the
position a field already had, so an ordinary edit can never renumber a schema
behind the person's back; moving one is `fields.reorder`, which renumbers a
whole scope group in one transaction and refuses to trade places across the
line between the shared fields and an account's own.

Views narrow on fields the same way they narrow on tags: `app.db` answers which
identities match, the index answers which rows those are, and the two sets
intersect. `field:` in the search box does the same over a search's frames.

A view that groups by a field (`def.group` of `field:<id>`) is the one place
the render cache is filled ahead of the rows: `openView` loads the values for
everything it is about to show before `showRows`, because values arriving one
rendered row at a time would group every row as "no value" and then reshuffle
the list under the reader.

### Saved views

A view is a stored `ViewDef` (`app_db::views`) plus an evaluation, never a
stored set of messages. `views.evaluate` builds one `SearchRequest` per account
from the definition, runs it through the same `search_index::query::search` the
search bar uses, and returns rows stamped by `mail_search::stamp_local_row` —
the same shape the search's index lane produces, so the list renders them with
no second path. The app never evaluates a view itself: a set difference against
a partly loaded list is a guess, not a view.

`date_from` and `date_to` are the first and last local second of the picked days.
Up to 2.29 a picked day was kept as its UTC midnight (or its last UTC second,
from a search): `date_window`, and its copy `viewWindow` in `src/utils/viewRange.js`,
read such a bound as that whole local day.

Accounts whose requests are equal but for the account run as one statement
(`SearchRequest::account_ids`): every FTS probe is uncorrelated and scans the
whole index, so a statement per account paid for the same match once per
account, on the index lock a click waits on. `views.counts` asks with
`limit: Some(0)`, which counts without reading a page. `views.evaluate` is a
foreground RPC; the app runs one `views.counts` at a time and shows skeleton
rows while a view evaluates, never the folder behind it.

A view lists **messages, not copies** (`SearchRequest::one_per_message`): a
message in several folders of an account is one row, by a copy outside Trash and
Spam, then one the vault holds, then the Inbox's. Badge, header, rows and
members count the same thing. `views.evaluate` answers a page and a `cursor`
(where it ended: core `PageKey`, the last hit's date and row id) for the next; the list asks for it as it is scrolled
(`viewStore.loadMore`), so the last message is always reachable, and shows no
total once all are listed. Delete everywhere takes every copy `views.copies`
can prove. The sender writes every header, so an equal Message-ID, sender,
subject and date only nominate a row of another folder: it is a copy once the
provider gives both one id (Gmail's X-GM-MSGID, a JMAP email id) or both bodies
were read, from the vault or the server, and are equal. Anything unproved (a
body nobody could read, a Graph message the vault does not hold) is left out,
and a local-only folder always is. The app hides the copies with the message
and purges them in a run of their own after the daemon proved the message, and
journals them only then. The phone's engine queues the nominated rows behind a
`purge` in `mobile.actions.apply` and compares the bytes the deleted-mail bin
captured before each one goes; one that differs comes back to its list. Downloaded
mail in Trash or Spam is listed, header-only rows there are not.

Two rules the definitions follow, both learned from bugs of the same shape:

- **A starter stores no name.** "Needs reply" written into `views.name` would
  pin English into the database for every locale, and a later language change
  could not undo it. Starters carry a `builtin` id and the app translates it;
  only a name someone typed is stored.
- **Folders are excluded by special-use, never by name.** A mailbox's name is a
  per-mailbox word (a German account's bin is `Papierkorb`), so `exclude_special`
  names IMAP attributes (`\Trash`, `\Junk`, `\Archive`) and the app resolves
  them to server paths per account when it runs the view.

`ViewDef.query` is written in one notation both sides read: `a && b || c d` is
(a AND b) OR the phrase "c d". The editor writes it (`src/utils/queryGroups.js`)
and `search_index::query::boolean_groups` evaluates it, each `&&` word being a
required phrase. A query with neither operator keeps the plain `plan_query`
path, so views saved earlier and the search bar mean what they meant.

The index gained a `flags` column for this (schema v3): the Maildir letters live
in the file name and `index_doc_from_light` strips them from `row_json`, so
Starred and unread were not answerable before. The migration reads them back out
of the file names the index already holds — no re-read of the vault — and a
rename (which is what starring a message *is*) updates the column.

Metadata is forgotten when its message is. A reconcile pass reports the
identities of the rows it removed and the daemon prunes `tag_assignments` and
`field_values` for them — but only after checking no other folder of that
account still holds the same identity, because a move is a removal plus an
insertion and the halves can land in either order. That check runs while the
index lock is held, before `app.db` is opened, so no path holds both in the
other order.

A tag-filtered view resolves its identities from `app.db` first and passes them
to the index as a whitelist through a temp table; every `app.db` read happens
before the index lock is taken, so no path holds both.

**Server-only mail.** The index also holds mail no file holds. Every pass over
a folder ends in `add_listed_rows`: a header-only row (subject, sender,
recipients, flags, no body) for each message the header cache lists and the
index does not, so views, search and the hide below know mail that was never
downloaded. It waits while the folder's header cache is partial, since such a
row could not be proved gone later, and the row goes once the server no longer
lists the message; its tags and fields stay, because a move unlists it in one
folder before the other lists it. Every list change nudges its folder
(`SyncEngine::note_change_inner` for each provider, `save_email_cache` for
mail the app fetched itself). A view leaves such a row out when it is in the
account's Trash or Spam (`SearchRequest::header_only_excluded`, by declared
role), or mail deleted from the inbox would come back in its view; downloaded
mail there stays, and search finds both. A pass that changed rows emits
`search-index-rows-changed`, on which the app asks for the view counts and the
hidden members again: its own ask right after the sync can come before the
pass. A folder with no vault directory at all gets no rows.

**Hiding view mail.** With `hideViewMail` on (default off), a folder's list
leaves out every message some saved view holds. The daemon decides membership:
`views.hidden_members` runs each view in `hideViewMailViews` (the person's
pick; `viewIds` on the call, absent means every view, an empty pick asks
nothing and hides nothing) over each account through
`search_index::member_keys` (keys only, uncapped, no row JSON, one index lock
hold per view and account), unions the hits per account and mailbox, skips
local-only folders, and narrows them to the uids the header cache lists, read
in units of 900 with the custody lock released between units, counting unread
from the cached server flags. It is background work, not in
`is_foreground_method`. An index or header cache that cannot answer is
`available: false`; the app reads that or the setting off as unknown, and
unknown shows everything (a failed call keeps the last answer). An empty
`members` is a real "nothing to hide".

**Last answers across a relaunch.** `views.evaluate` (a saved view by
`viewId`; never select-all `members` or the editor's preview by `def`),
`views.folders`, `views.counts` and `views.hidden_members` keep their last
real answer in `view-answers/<sha256>.json` in the app dir (`last_answer` in
`handlers/views.rs`; the question is the call without the account details, plus
the sorted account ids; written only when it changed, through a rename). While
the index is closed (a relaunch, before the app's configure opens it) or
building, the call answers with that file, `stale: true` where the reply has an
`available` field; never while the index is off. So a relaunch opens a view on
its last rows and keeps its mail out of the folders at once. The app reruns a
`stale` view, and recounts the badges and the hidden mail, when
`search-index-progress` first says the index can answer (`ViewsReindexNotice`);
a count, itself possibly stale, never reruns a stale view.

The app keeps the answer in `viewHideStore` as `account|mailbox|uid` keys plus
per-mailbox hidden and unread counts, and filters only through `rowVisibility`
(`viewHidden`): the folder list, every INBOX badge (accounts not on screen too,
through `useEmailScheduler`) and the Bulk Operations pool, which always applies
it, since its pool is the folder's whatever the list shows. The list never
applies it inside a view or a search: there the view's or the search's own rows
are the point. It is asked for only while the setting is on, one ask at a time
(an ask made during one gets the single ask after it), after each view count
refresh, and when the setting flips. The header's total is the server's less
the daemon's hidden count, derived for display only; store `totalEmails` stays
the server's. A closed folder's badge is STATUS unseen less the views' unread
there, never below zero.

A view made later joins every pick that names one (`hideNewView`, viewStore.js); an empty pick stays empty.

An accepted limit: during a search, Explorer's conversation grouping draws a
hit's siblings from the folder's (hidden) list, so a sibling a view holds that
is not itself a hit drops out of the conversation there.

**Threads in a view.** A view's list is threaded like a folder's. `views.evaluate`
answers `threadRows` beside its page: the rest of each row's conversation
(`custody::cache::conversations`: what it answers and what answers it, by header
id, over two indexes on `header_cache`), from any folder but Trash, Spam and
Drafts. The phone asks its engine once per listing (`mobile.views.conversations`).
They live in `searchStore.searchThreadRows`, each marked `_contextOnly`: threaded
with the rows and readable, never listed, counted, ticked by the thread's row or
acted on by it (`threadRowMembers`). `searchThreadRows` is null over a search,
whose hits stay flat.

**View builder.** The reader offers an email's distinctive words, to add to a
view or make one from. The daemon ranks them: `views.keywords` takes the text
the index stores for the message (subject and stripped body), keeps up to 150
candidate words (`search_index::keywords::candidates`: 4 to 25 characters, 2
to 8 when CJK, no numbers, ids, hashes, URL or address pieces, long blobs or
`>` quoted lines, subject words counted 3x) and scores each
`(1 + ln tf) * ln((N+1)/(df+1))`, sublinear so a quoted thread repeating a
word does not win on repetition. Each `df` is one probe of the trigram
`msg_fts` table (`msg_cjk` for a short CJK word), matched the way a search
matches, so it is a substring count: "invoice" also counts "invoices". From 50
indexed messages a word in more than a fifth of them is dropped, and each
probe stops counting at that cut (`df_cap`). A word the index never saw is
dropped only when the message's body is itself indexed. Every probe is its own
lock hold and calls `note_foreground`, so the indexer stays parked for the
whole loop and a click gets the lock between probes. The 15 best are kept. A
reply is cached (64 entries, keyed with the data dir and the Message-ID, so a
reused uid misses) only for a body-indexed message, since an earlier answer
changes once the indexer reaches it; the readiness gate runs before the cache,
and an index lost mid-loop answers `available: false`, never "no words".

A view also names its senders. `ViewDef.senders` allows only those, `exclude_senders` blocks them, `exclude_recipients` drops mail sent to a whole address (To, Cc or Bcc) and `exclude_messages` drops single messages by `msg_key`; the four reach the index as `from_any`, `from_not`, `to_not` and `exclude_keys` and are ANDed with the words. `to` and `exclude_to` are the free-text pair: the index reads both through the one `to_clause`, as `recipient` and `recipient_not`, so two views with the same text, one in each, split the mail between them with nothing in both and nothing lost. Each may name several addresses or domains with commas between (`recipient_texts`, twin of `recipientTexts` in `src/utils/recipientGroups.js`; a comma inside a name splits nothing). A sender rule is one exact column compare, never a substring: a name with an `@` is a whole `from_addr_lc`, one without is a domain and takes its subdomains (`@d` or `.d` suffix), so `n@x.test` is not `ann@x.test`. `views.senders` answers who sends what the view finds with its sender rules left off (`core::query::sender_counts`, the same `where_clause` as a search), flagging the account's own addresses, so the builder can offer Allow, Block and Hide mail I sent. The app only sorts the answer into a standing per sender (`utils/senderRules.js`); the filtering is the daemon's.
`views.keyword_detail` runs one search for a word across the accounts (none
named is every account) and names the top ten senders and subjects among the
first 2000 hits, subjects without `Re:`/`Fwd:`. Both are foreground RPCs
(`is_foreground_method`): a person is waiting.

The app only picks among them. `ViewBuilderPanel` shows the words as chips and
`KeywordHovercard` asks `keyword_detail` once per word per panel, only once
its card has rested on the word (hover or keyboard focus). Senders and subjects go through `Private`, and a chip
through `PrivateWord`, which reads the lowercased word capitalised so a
surname is masked like a name. Adding from an email also
adds its account and folder to a view that names some (`reachOf`, viewStore.js), or the view would never
hold that email. "Add to view" appends each word as an OR group
of its own (`appendTerms`): one more way in, never a narrowing, and the rest
of the query keeps its meaning, an operator-free query being rewritten as the
AND group it always was. A view that searched no words is narrowed by them,
and the panel asks first. "New view" goes through `createView`, so the free
cap is decided in one place, scoped to the email's account and, when asked,
its folder. Whether the builder is open is `viewBuilderStore`, not persisted
and shared by every reader, so it survives a change of email and the move into
a thread, where only the focused message shows it. With `hideViewMail` on, a
thread re-read keeps an open message a view has just come to hold, while its
folder still has it, so the email a word came from stays in the reader.

The one-time move of the pre-SQL JSON files runs on the first open of each store and retires each file to `<name>.pre-db-<stamp>` (never deletes it). `app.db`'s import runs entirely inside one `BEGIN IMMEDIATE` with a `legacy_import` marker set in the same transaction, because the app and the daemon can both reach it at the same launch and `transfer_stats` rows accumulate rather than replace.

Two files deliberately stay outside both stores: `accounts.json` (the frontend owns it, and a second writer would turn a same-process race into a cross-process one) and `email_cache/<account>_<mailbox>/graph_id_map.json` (the Outlook uid ledger, which needs a cross-process file lock and must travel with the vault). Those sidecar directories therefore still exist; they just hold nothing but the ledger.

### Contacts (people)

One Person per human, built from the user's own mail plus their edits. Logic is in `mailvault_core::people` (`src-core/src/people/`); the daemon exposes it as `people.*` RPCs (`handlers/people.rs` reads, `handlers/people_write.rs` writes); the app is a view over a Zustand store (`peopleStore`) that only calls those RPCs. Phase 1 is local only: contacts never go to a mail provider and nothing is read from one.

**Tables (custody.db, schema V4).** Durable, never rebuilt from mail: `person` (name, notes, vip/pinned/blocked flags, soft-delete stamp), `source_record` (the vCard-shaped data of a person: emails, phones, org, plus unknown vCard lines kept verbatim; `source_kind` is `local` or `import`, and is the hook for provider records later), `person_link` (record to person), `record_address` (the normalised address of each record, the join key to mail), `person_journal` (undo log) and `review_dismissed` (addresses the user declined). Derived: `message_addr`, one row per message, address and role (from, to, cc), keyed by account, mailbox and uid, with `counted` and a `msg_key`. It can be dropped and rebuilt from `header_cache` without losing anything the user typed. User and imported data never go in the older derived `contacts` table (`replace_account` wipes it).

**Journal and undo.** Every mutation (create, edit, delete, merge, split, import) writes the primitive steps that reverse it (`put_person`, `drop_person`, `put_record`, `drop_record`, `set_link`) in the same transaction as the change. Undo only reverses the newest entry that is not already undone, so an inverse never runs against state a later operation changed; there is no redo and no way to undo something older first. One import writes every entry under a shared `grp` id and undoes as one action. Merge keeps its records, so a merge can be previewed first and split apart again.

**Keeping `message_addr` current.** It is maintained inside the `custody::cache` header writers, in the same transaction as the `header_cache` write, so a message and its address rows cannot disagree. The legacy JSON import (`custody::import`) writes `header_cache` outside those writers and indexes each row it inserts itself. Vaults that existed before V4 are covered by the `people-index` background thread (`people_index.rs`): background QoS, at most 500 rows per custody lock hold, waiting for a quiet UI between chunks, idempotent and resumable (`people.list` reports `indexReady`).

**Counts and lists.** Counts exclude Trash, Junk, Drafts, Outbox, Templates and Bulk; Archive counts. Gmail's All Mail and Important are not excluded, because Gmail shows one message under several labels: counts and the by-date correspondence list dedupe by `msg_key` (the Message-ID, falling back to the mailbox and uid) per account.

**Own addresses come from the app.** The daemon stores none. Every request that needs them (`people.stats`, `people.messages`, `people.senders`, `people.suggest`, `people.review.list`) carries `ownAddresses` (login, default From and aliases, from `src/utils/ownAddresses.js`), so a new alias applies at once. They are filtered at query time, never at write time.

**Favorites** are the `vip` flag of a saved contact; favoriting an unsaved sender saves it as a contact first (`people.review.accept`), so a favorite is always a contact. The scan loops live in `handlers/people_scan.rs`, the shared per-address aggregate SQL in `people/senders.rs`.

**RPCs.** Reads: `people.list` (search, sort by name, total or last contact, VIP filter, paged), `people.get`, `people.stats` (by contact id, or by `addresses` for an unsaved sender, keyed by address), `people.messages` (correspondence by date, filtered and paged; by contact `id` or by sender `address`), `people.senders` (every address that sent mail, saved or not, searched, sorted and paged; answers `{items, total}`; the pool is re-aggregated from `message_addr` in 2000-address pages, one lock per page, each row linked to its live contact and favorite flag), `people.owners` (address to saved contact and favorite), `people.suggest` (ranked with the reasons for each), `people.review.list`, `people.journal`, `people.proposals` (duplicate candidates) and `people.merge_preview`. Writes: `people.create`, `people.update`, `people.delete`, `people.merge`, `people.split`, `people.undo`, `people.review.accept`, `people.review.dismiss`, `people.import_vcf` and `people.export_vcf`. Anything that scans many rows or people is paged so each custody lock hold lasts tens of milliseconds, and the interactive reads (`list`, `get`, `stats`, `messages`, `senders`, `owners`, `suggest`, `review.list`) are in `is_foreground_method`, so background work yields to them. The vCard reader keeps unknown lines through an edit and tolerates a BOM, CRLF or LF, folded lines, several cards in one file, a huge `PHOTO` line and unknown encodings. Export writes name, emails, phones, org, notes and the flags as `X-MAILVAULT-VIP`, `X-MAILVAULT-PINNED` and `X-MAILVAULT-BLOCKED`, through the same folder-slot forwarder as every other export (`export_folder.rs`): the shell resolves and holds access, the daemon writes.

**Contacts seen in mail (compose pickers, privacy names).** Separate from the address book. The daemon's in-memory contacts index (`contacts_index.rs`, persisted to the derived `contacts` table) holds, per account, every address on a header in a non-system folder with its first name, count and last date. It is fed by the sync engine's header writes and by `save_email_cache` (rows new to the header cache only, so a re-save never inflates counts), and seeded once per account from `header_cache`. `people.contacts.top` (latest and most popular, per account or all), `people.contacts.search` (address prefix or name substring, the From account's contacts first, then most recent) and `people.contacts.names` (every name, own included, for the privacy dictionary) rank it with `mailvault_core::people::seen` in memory. The two pickers then add the address book's contacts that no mail holds (`seen::add_book`), under every account and after the ones seen in mail: a keystroke waits at most 150 ms for the custody database and otherwise uses the book as last read. `people.suggest` does not serve compose: it knows only book people and addresses the user wrote to. Contacts with the `blocked` flag (shown as "Don't suggest when writing") are left out of both pickers, also when mail holds them, on the phone too; the flag touches no mail.

**Safety copy, backup, move and transfer.** The daemon writes `Contacts/contacts.vcf` in the vault (`people_snapshot.rs`, a background thread, about 30 seconds after the last change, a page of at most 200 people per custody call). Custody stays the truth; the file is what the other paths carry. `Contacts` is one of the vault directories, so a vault move carries it, and a vault with no people but a `contacts.vcf` (restored, moved or copied) gets them back once. The backup mirror copies it to `<mirror>/Contacts/contacts.vcf` next to the pending-purge and local-folder passes, and copies it back into the vault only when the vault copy is missing. Account transfer cannot reach custody through `app.db`'s snapshot, so the bundle's `appConfig.contacts` carries the contacts as one vCard text, filled on export and imported in chunks as one undoable group on apply.
