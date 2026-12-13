# outlook-pst, vendored

Microsoft's `outlook-pst` 1.2.0 (MIT, see `LICENSE`), the PST/OST reader behind MailVault's
Outlook import (`src-core/src/mail_import/pst.rs`).

- Upstream: https://github.com/microsoft/outlook-pst-rs, crate `outlook-pst` 1.2.0, commit
  `1397836e73b690dbb09663f66056012fced45ff9` (`crates/pst`).
- Fixes from: crate `outlook-pst-ost` 1.3.0 (MIT), https://github.com/lwm-luminx/markdown-extract,
  commit `84f8fe977968593fd33b17c16aaa7fb80369cfba` (`vendor/outlook-pst`). That crate is exactly
  1.2.0 plus the fixes below; its `src/` was diffed against 1.2.0's hunk by hunk, and every hunk is
  one of them. The vendored `src/` is 1.2.0 with that diff applied, plus the MailVault additions below.
- Left out: `examples/` and every dev-dependency (anyhow, clap, codepage-strings, compressed-rtf,
  crossterm, ratatui, tracing-subscriber); the crate's own unit tests need none of them.
  `Cargo.toml` is written by hand with the four runtime dependencies (byteorder, flate2, thiserror,
  tracing), all already in the workspace's lockfile.

## Fixes from outlook-pst-ost 1.3.0

1. Heap `cFree` tolerance (`src/ltp/heap.rs`, `HeapNodePageMap::new`): a heap page whose
   `HNPAGEMAP.cFree` disagrees with its allocation table is accepted instead of failing with
   `InvalidHeapPageFreeCount`. Readers never use `cFree` and real files carry stale ones.
2. Message without a sub-node tree (`src/messaging/message.rs`, `MessageInner::read_embedded`): a
   message node with no sub-node tree opens with no recipient or attachment table instead of failing
   with `MessageSubNodeTreeNotFound`.
3. Multi-valued GUID read (`src/ltp/prop_context.rs`, `PropertyType::MultipleGuid`): read as
   concatenated GUIDs with no count in front, as `write` stores it. The old read took a GUID's bytes
   as a count of gigabytes of GUIDs.
4. Outlook 2013+ OST layout (`NdbVersion::Unicode4k`, `wVer` 36), read-only:
   - `src/ndb/header.rs`: `wMagicClient` `SO` (OST) accepted beside `SM`; `wVer` 36; `wVerClient`
     12 accepted for that layout; the header remembers its version.
   - `src/ndb/read_write.rs`: BTree pages of 4 KiB (two-byte `cEnt`/`cEntMax`, trailer at 4072),
     told apart from 512-byte pages by where a trailer with a matching CRC sits
     (`read_unicode_btree_page`); `BTreeEntryReadWrite::read_4k`.
   - `src/ndb/page.rs`: a block BTree leaf entry of a 4 KiB page carries the block's inflated size
     (`BlockBTreeEntry::inflated_size`); `RootBTreePage::read` reads either page size.
   - `src/ndb/block.rs`: blocks in 512-byte aligned slots with a 24-byte trailer, up to 65512 bytes
     inflated, zlib-compressed when the inflated size differs from the stored one (`read_4k_block`,
     inflated with `flate2`); `UnicodeBlockTrailer::new` accepts the larger size.
   - `src/lib.rs`: `start_write` refuses a 4 KiB-layout file (the layout is read-only).

The fork reports these checked against the Outlook-written OSTs of java-libpst and pst-extractor.
MailVault has no OST under a usable licence, so the 4 KiB layout is not exercised by MailVault's
tests.

## MailVault additions

Both are needed for the nested embedded messages in Outlook 16's own output (the committed
`src-core/tests/fixtures/mail_import/workshop.pst`), and both only add API or turn an error into an
empty value; nothing that read before reads differently.

1. `src/messaging/message.rs`: `UnicodeMessage::open_embedded` / `AnsiMessage::open_embedded`. An
   embedded message (attachment method 5) is handed out by `Attachment::data` as `Rc<dyn Message>`,
   which cannot open attachments of its own (`*Attachment::read` takes the concrete message type), so
   a message nested inside an embedded message could not be read. This opens the embedded message
   from its `PidTagAttachDataObject` node as the concrete type, as the attachment reader does.
2. Embedded message attachments without `PidTagAttachMethod`. Classic Outlook 16.0.20625 writes the
   attachment object of an embedded message with only `PidTagAttachSize` and `PidTagDisplayName`; the
   method (5) is in the attachment table row and the message sits in the attachment's own sub-node
   tree. `src/messaging/attachment.rs`: an attachment object with no method opens with no data
   instead of failing with `AttachmentMethodNotFound`. `src/messaging/message.rs`:
   `MessageInner::attachment_message_node` and `UnicodeMessage::open_attachment_message` /
   `AnsiMessage::open_attachment_message` find that message in the attachment's sub-node tree (a
   normal or associated message node, else the first node that is not a table or attachment).

## Updating

When an `outlook-pst` release carries these fixes, replace this directory with it (keeping the
MailVault additions or their upstream equivalents), rerun `cargo test -p mailvault-core mail_import`, and
update `public/licenses/rust/outlook-pst-mit.txt` if the copyright line changes.
