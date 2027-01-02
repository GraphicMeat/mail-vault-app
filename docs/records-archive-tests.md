# Records archive: what it promises and the test that proves it

A person who audits the archive asks for each promise and its proof. This table answers that.
`tests/unit/recordsDemands.test.js` fails when a test named here is missing or switched off, and
`scripts/records-evidence.mjs` runs them all for each release and attaches the results to it.

"Core" is `src-core/src/records/`, "proof" is `src-core/tests/records_proof.rs` (whole backups against mock servers),
"daemon" is `src-daemon/src/handlers/records_tests.rs`.

| Promise | File | Tests |
| --- | --- | --- |
| Complete: a mail from an IMAP, Microsoft or JMAP server is kept byte for byte | src-core/tests/records_proof.rs | imap_mail_is_archived_byte_for_byte, outlook_mail_is_archived_byte_for_byte, jmap_mail_is_archived_byte_for_byte |
| Complete: each mail a backup writes has its line in the log | src-core/src/records/tests.rs | what_a_backup_writes_is_logged_and_proved_with_and_without_a_password |
| Complete: a run that was killed is made good by the next one | src-core/src/records/tests.rs | a_backup_that_was_killed_is_made_good_by_the_next, a_write_the_power_cut_loses_nothing_and_is_no_fault |
| Complete: mail copied outside a run is in the log at once, also when the app is killed between the two | src-core/src/records/tests.rs | a_mail_copied_outside_a_run_is_in_the_log_at_once, a_copy_outside_a_run_that_was_killed_is_made_good_by_the_next_run |
| Restorable: a restored account holds the same mail | src-core/tests/records_proof.rs | a_restored_account_holds_the_same_mail |
| Unchanged: an untouched archive passes the check | src-core/src/records/tests.rs | an_untouched_archive_proves_everything_and_the_code_proves_the_seals |
| Unchanged: a changed, missing, swapped or added file is named | src-core/src/records/tests.rs | each_way_to_tamper_with_a_file_is_named |
| Unchanged: read and star marks do not count as a change | src-core/src/records/tests.rs | flags_rename_a_file_and_change_nothing |
| Unchanged: a damaged copy is written again and never silently replaced | src-core/src/records/tests.rs | a_damaged_copy_is_written_again_and_any_other_mail_is_set_aside |
| Log: a line that was changed, removed, added or moved is seen | src-core/src/records/tests.rs | each_way_to_tamper_with_the_log_is_seen |
| Log: a shortened log is seen, also after more was written | src-core/src/records/tests.rs | a_shortened_log_is_seen_also_after_more_was_written |
| Log: a past that was written anew breaks the seals | src-core/src/records/tests.rs | a_rewritten_past_breaks_the_seals |
| Log: today's key does not open an earlier line's seal | src-core/src/records/seal.rs | a_later_key_says_nothing_about_an_earlier_line, a_code_survives_being_written_down |
| Log: a new computer or a new recovery code goes on without a gap | src-core/src/records/tests.rs | a_new_computer_goes_on_and_a_new_code_covers_what_follows |
| Log: an outside timestamp is checked against its line | src-core/src/records/stamp.rs | a_services_answer_is_checked_against_the_line_it_is_about |
| Log: a timestamp service that fails harms nothing | src-daemon/src/handlers/records_tests.rs | a_service_that_answers_nonsense_leaves_the_log_alone |
| Log: folder renames and moves are written down | src-core/src/records/tests.rs | the_log_follows_every_rename, a_moved_folder_takes_its_mail_and_period_along |
| Log: a folder rename beside a settings change misses no mail | src-core/src/records/drive.rs | a_forgotten_place_has_its_notes_in_the_log_whoever_still_holds_it |
| Retention: a period ends with the year and never gets shorter for mail already kept | src-core/src/records/tests.rs | a_period_runs_to_the_end_of_the_year_and_never_gets_shorter_for_mail_already_here |
| Retention: a hold stops every deletion | src-core/src/records/tests.rs | a_hold_stops_everything_whatever_the_period |
| Retention: only expired mail can be deleted, and not during a hold | src-daemon/src/handlers/records_tests.rs | only_expired_mail_is_deleted_and_never_during_a_hold |
| Lock: every deletion is answered by the lock and written down | src-core/src/records/tests.rs | the_lock_answers_every_deletion_and_writes_it_down |
| Lock: it stays shut when its own records are damaged | src-core/src/records/tests.rs | the_lock_stays_shut_when_the_records_are_damaged |
| Lock: no code changes the backup folder without asking it | tests/unit/recordsLock.test.js | lets nothing change the backup folder behind the records archive, finds the places it watches |
| Encryption: each mail is its own encrypted file and opens to the same bytes | src-core/tests/records_proof.rs | with_a_password_each_mail_is_its_own_encrypted_file_and_opens_to_the_same_bytes |
| Encryption: the password or the recovery code opens it, and so does GnuPG | src-core/src/records/keys.rs | a_mail_comes_out_as_it_went_in_with_the_password_or_the_code, gnupg_opens_a_mail_with_the_key_beside_it, a_mail_somebody_else_encrypted_is_not_taken_for_ours |
| Encryption: every proof still holds | src-core/src/records/tests.rs | a_password_encrypts_mail_and_log_and_every_proof_still_holds |
| Encryption: it can stop anywhere and go on | src-core/src/records/tests.rs | encrypting_can_be_cut_anywhere |
| Encryption: a key somebody else put on the drive is not used | src-core/src/records/tests.rs | a_key_somebody_else_put_on_the_drive_is_not_used |
| Encryption: a new recovery code replaces the old one | src-core/src/records/tests.rs | a_new_code_for_an_encrypted_archive_replaces_the_old_one_and_needs_a_secret |
| Export: the chosen mail, readable, tied to the log | src-core/src/records/tests.rs | an_export_holds_the_chosen_mail_readable_and_tied_to_the_log |
| Export: holds the same bytes as the server had | src-core/tests/records_proof.rs | an_export_holds_the_same_mail |
| Export: refuses a mail that was changed | src-core/src/records/tests.rs | an_export_refuses_a_changed_mail |
| Export: an encrypted archive asks for its password | src-daemon/src/handlers/records_tests.rs | a_password_encrypts_what_is_there_and_an_export_asks_for_it |
| Operation: from start to export, as the app does it | src-daemon/src/handlers/records_tests.rs | an_archive_from_start_to_an_export |
| Operation: a job and a backup never meet, and a missing drive is said | src-daemon/src/handlers/records_tests.rs | a_job_and_a_backup_never_meet_and_a_missing_drive_is_said |
| Report: a fault is named and the archive is never called good | src/services/__tests__/records.test.js | names each mail that is wrong and never calls the archive good |

## What it does not promise

- It does not stop a person with full rights on the computer from deleting files. It makes sure that this is seen: the
  check names each missing or changed mail. Without the recovery code or an outside timestamp, a person who has both the
  drive and this computer's key could write the whole log anew; with either, that shows too.
- With a password, the mail files and the log are encrypted. The Message-ID's hash, the size and the date of a mail stand
  outside, and so do the copies on this computer and the contacts file.
- The archive holds what a backup saw. Mail deleted on the server before the first backup is not in it.
- It has not been audited or certified.

Tested with mock servers only: not with a real drive that is pulled out, a real account, or the real timestamp service.
