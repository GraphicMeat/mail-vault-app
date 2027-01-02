#!/usr/bin/env python3
"""Writes names.blood from the daemon's own lists: methods.json (names and time limits) and events.json.

    python3 names.py /path/to/mail-vault-app          write names.blood
    python3 names.py /path/to/mail-vault-app --check  exit 1 when names.blood is behind the two files
"""
import json, pathlib, re, sys

# What `read_only` lets through. Checked one by one in the daemon's source (commit fdeb2b4b1): none
# of these changes mail, settings, accounts, views or keys on a vault MailVault has opened before. (In one it never
# opened, views.list writes the starter views, as MailVault's first start does.) Some refresh the daemon's own caches
# (view-answers/, the vault registry). Left out on purpose:
#   vault_uid_sets      starts the pass that renames files of old imports, and repairs a renumbered folder
#   maildir_read_light  keeps a decrypted copy of an encrypted mail and the certificate of a signed one;
#                       maildir_read_light_batch gives the same letter and keeps nothing
#   people.contacts.*   the first one builds the contacts index, and puts an older one aside
#   search_index_status can send the index worker to repair the index
#   drafts.list, mail_search_start, .. only with harmless params: `harmless` in client.blood, which also refuses the
#                       params that make the daemon sign in to a server whatever the call is
READS = """
ping daemon.heartbeat daemon.status
accounts.list settings.get
views.list views.counts views.hidden_members views.evaluate
load_mailbox_cache load_email_cache_meta load_email_cache_window
maildir_read_light_batch backup_scan_uids body.verdicts
render.open render.tile render.close
load_email_cache_partial load_email_cache_by_uids local_index_read list_local_folders folders.activity counts.unread views.folders
tags.list tags.for_messages auto_tags.list snooze.list follow_up.list fields.list fields.values notes.list
scheduled.list scheduled.suggest_tz compose.check compose.reply_context aliases.list
search.suggest views.suggest_senders views.suggest_terms views.senders header_cache_month_histogram sync.status body.scan body.classify_links
people.list people.get people.stats people.messages people.senders people.owners people.proposals people.review.list people.journal
insights.status insights.aggregate insights.messages
classification.status classification.results classification.summary unsubscribe.senders unsubscribe.history
op_journal_read delete_queue.list folder_move.status mbox_upload_status mail_import_status abd.status get_migration_state
backup.schedule.get backup.uncopied cleanup.rules.get cleanup.status custody_status maildir_storage_stats maildir_orphan_stats
snapshot.list snapshot.load storage_format_get storage_format_retired vault_get_status vault_gap_count
policy.accounts portable.status premium.status keychain.status net.activity net.summary net.retention
""".split()


def words(name):
    return re.sub(r"([a-z])([A-Z])", r"\1_\2", re.sub(r"[.\-]", "_", name)).lower().split("_")


def constants(names):
    """backup.cancel and backup_cancel are two calls: the one without a dot becomes BACKUP_CANCEL_FLAT."""
    plain = ["_".join(words(n)).upper() for n in names]
    out = [c + "_FLAT" if plain.count(c) > 1 and "." not in n else c for c, n in zip(plain, names)]
    if len(set(out)) < len(out):
        sys.exit("two calls share a constant")
    return out


def source(app):
    methods = json.loads((app / "src-daemon/methods.json").read_text())
    events = json.loads((app / "src-daemon/events.json").read_text())["daemon"]
    known = {m["name"] for m in methods}
    if missing := [r for r in READS if r not in known]:
        sys.exit(f"reading calls the daemon no longer has: {missing}")
    for m in methods:
        if m["replySecs"] == 0:
            sys.exit(f"{m['name']}: 0 seconds would read as no limit")
    out = [
        "// Written by names.py from the daemon's methods.json and events.json. Do not edit.",
        "namespace client",
        "",
        f"pub const METHOD_COUNT: u64 = {len(methods)}",
        f"pub const EVENT_COUNT: u64 = {len(events)}",
        "",
        "/// One call the daemon answers. Only the names below exist, so a wrong one doesn't compile.",
        "@derive(Copy, Eq) pub struct Method { priv n: u16 }",
        "/// `secs` 0: today's client waits without a limit. `reads`: allowed when the client is `read_only`.",
        "priv struct MethodRow { name: str, secs: u16, reads: bool }",
        f"priv const METHODS: [MethodRow; {len(methods)}] = [",
        *[
            f'    MethodRow {{ name: "{m["name"]}", secs: {m["replySecs"] or 0}, reads: {str(m["name"] in READS).lower()} }},'
            for m in methods
        ],
        "]",
        *[f"pub const Method.{c}: Method = Method {{ n: {i} }}" for i, c in enumerate(constants([m["name"] for m in methods]))],
        "",
        "/// One event the daemon sends.",
        "@derive(Copy, Eq) pub enum Topic {",
        *[f'    {"".join(w.capitalize() for w in words(e))}' for e in events],
        "}",
        f"priv const TOPICS: [(str, Topic); {len(events)}] = [",
        *[f'    ("{e}", .{"".join(w.capitalize() for w in words(e))}),' for e in events],
        "]",
        "",
    ]
    return "\n".join(out)


if __name__ == "__main__":
    text = source(pathlib.Path(sys.argv[1]))
    file = pathlib.Path(__file__).with_name("names.blood")
    if "--check" in sys.argv:
        sys.exit(0 if file.exists() and file.read_text() == text else "names.blood is behind the daemon's lists: run names.py")
    file.write_text(text)
