# screens/find

Search (`.Search`, drawers in `.Over`), explorer (`.Explorer`), view builder (`.ViewBuilder`) and Settings > Views (`.Page { "views" }`). `ROWS.md` says what is done.

Today's logic is ported as plain functions with tests: `query.blood` (searchQuery, searchTags), `scope.blood` (targets, request), `run.blood` (frames and rows), `explorer.blood`, `views.blood` (queryGroups, viewDefFromSearch, editor form). `samples/checkfind` draws today's states.

## For other screens
- The list draws `hole(.Search)` and `hole(.Explorer)` above its rows, asking `fills` first.
- The list shows only `desk.branch` when it is `.Some`; `.Some([])` means no rows: give `.Explorer` the room.
- The search button and `/` say `SearchFor { text: "" }`: it opens the search, and closes an open one.
- `find` sets `desk.place = .Search`, writes `desk.rows`, says `Rows`; leaving it says `Go` to the place before.
- The reader draws `.ViewBuilder` when it `fills`; whoever has "build a view" says `ViewFrom`.

## How the files are split
- Search: `search`, `run`, `query`, `scope`, `token`, `bar`, `sheets`, `filters`, `picks`, `history`, `save`. Folder names of servers: `utf7`.
- Explorer: `explorer` (groups, conversations), `explorerview`.
- Views: `views` (definitions and the form), `settings` (the page), `viewslist`, `editor`, `editorparts`, `typeahead`, `textdiff`.
- In the reader: `builder` (what it does), `reader` (how it looks). The index's chip, offer and notice: `index`.

## Wanted differences
- A save or delete that may or may not have happened is never resent; the list is read again.
- Words and senders picked together in the builder are one save; today makes two, and can stop half way.
- See `wanted.txt`.

## Reads
Change nothing, but `read_only` refuses them, so there is no search, preview or word of a mail in a program that only reads:
`mail_search_start`, `mail_search_cancel`, `search.suggest`, `tags.list`, `tags.for_messages`, `fields.list`, `fields.values`, `views.keywords`, `views.keyword_detail`, `views.senders`, `views.suggest_senders`, `views.suggest_terms`, `search_index_status`.

## Against today
`checkfind` also writes the calls of each state (`<ours>.calls.json`). Of `mail_search_start`, `search.suggest`, `views.list` and `views.evaluate` every field is the same but the accounts, their folders and the ids, which the made-up window has of its own; today's states repeat some calls, as its steps are played one after the other.

## Limits
- Grouping by receiver knows `to` alone: the list's rows have no copies (`cc`, `bcc`), which today reads too. The builder reads the mail for them.
- The marks of a group are what the daemon says of each mail (`body.verdicts`), asked once a mail.

## Wanted from the base
- `client.Mail`: `cc` and `bcc: Option<Vec<Person>>`, if the daemon is made to send them.
- `frame`: a page that asks before it is left: `Say.MayLeave { page: str }`; now the question comes after the settings are closed, and "Keep editing" opens them again.
- `frame`: one `decode_utf7(s: str) -> str` for all screens.

## Not checked
No real daemon. macOS and Windows. Spoken names by a screen reader. 10,000 explorer groups. Dragging with a real pointer (its moves are tested).
