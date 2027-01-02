# People

Contacts (details, merge, review), Insights (map, timeline, calendar), Notes to self, focus
sessions without the 3D scenes, the AI providers, Auto tags, Unsubscribe and Cleanup settings
pages, the unsubscribe dialog, one-time code bubbles and private mode. State per row: `ROWS.md`.

It fills `.Main` when `desk.screen` is Contacts, Insights or Notes, `.Page` for `ai-providers`,
`auto-tags`, `unsubscribe` and `cleanup`, `.Dialog` for the merge and focus dialogs, `.Hud` for
code bubbles and `.Fatal` while a focus session runs.

`scenes.mjs` opens 62 states of today's app and writes their measures to `today/`; `made.json` is the
made-up mail behind them. `samples/checkpeople` draws the same states:

    blood build checkpeople.main -o /tmp/checkpeople
    /tmp/checkpeople screens/people OUT light PICTURES [state,state]
    node checker/compare.mjs screens/people/today/light.json OUT/ours.json --wanted screens/people/wanted.txt

## Compared with today

62 of 62 states are alike, in light and in dark, next to 505 differences named in `wanted.txt`. By cause:
faces with a name of their own (digits in columns, even width, bold for 650), bold names a little narrower, the
five small date fields of today against one of ours, the lines of wrapped text, lanes and columns that aren't seen,
the ground of a canvas, the 3D scenes, and menus and icons of the base. Of the mail beside Insights and Notes only
what is ours is compared: the list or the columns, and the line over the mail.

`tags.remote.ask` can't be compared: the question doesn't open in today's app with made-up mail.

The calls differ on purpose: free people's cleanup asks nothing, settings are changed by `settings.patch`
rather than written whole, and pictures of senders (`gravatar`) and checks of an open mail are the reader's.

## Wanted differences

- Under 760 points the mail stands under the matches, as today; the mail itself is the reader's.
- The focus lock has no scene: the plan leaves the 3D scenes out.
- The AI key is typed in the system's password field (`Order.SecretOpen/SecretRead`), so it
  never passes through this package's state as typed text.
- A mail's date in cleanup's preview is written out; today shows it as the computer keeps it.

## Reads

Further calls used here that change no mail, settings or accounts (daemon handler, under
`src-daemon/`). The handlers were located, not audited line by line, so check before adding
them to `packages/client/names.py`.

- `people.list` handlers/people.rs:71, `people.get` :90, `people.stats` :94,
  `people.messages` :113, `people.senders` :134, `people.owners` :146,
  `people.contacts.names` :171, `people.review.list` :175, `people.journal` :179,
  `people.proposals` :183, `people.merge_preview` :184
- `people.export_vcf` handlers/people_write.rs:160
- `insights.build` handlers/insights_aggregate.rs:287, `insights.status` :318,
  `insights.aggregate` and `insights.messages` :322, `insights.release` :343
- `notes.list` handlers/notes.rs:57
- `ai.providers` handlers/ai.rs:30
- `auto_tags.preview` handlers/auto_tags.rs:29, `auto_tags.list` :67
- `tags.list` handlers/tags.rs:89
- `unsubscribe.history` handlers/unsubscribe.rs:292, `unsubscribe.senders` :305
- `classification.summary` server.rs:777, `.results` :778, `.status` :780
- `load_email_cache_by_uids` handlers/cache.rs:508
- `maildir_read_light_batch` is already in the list.

## Wanted from the base

- `controls.text_area<M>(mut v, c, key, name, hint, value, h: f32, send: |move str| -> M)`: a field of several lines.
- `words.Words.region() -> str`: the price in pounds where today shows pounds.
- A corner that toasts and code bubbles share, so that neither covers the other.
- Scrolling sideways in `View.scroll`; the notes columns are moved by `motions.place` until then.

## What other screens must do

- Reader: draw `desk.beside` in `Spot.Beside { w }`, and read it again on `Say.MailChanged`. This package sets the row
  when a match or card is opened, and takes it back when it is closed or the page is left.
- List, reader: say `Say.Unsubscribe { mail }`; the question and the rest happen here.

## Not checked

- Never run against a real daemon, nor with a screen reader. In the whole window the pages were opened with a
  pointer on made-up mail. Insights stays at "Reading local headers" there, as nobody tells the end of a build.
- The mail beside a match or card: the reader didn't draw `Spot.Beside` yet, so its place was empty.
- The system's password field and pictures, which are made on the Mac only.
