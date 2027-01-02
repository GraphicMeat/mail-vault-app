//! MailVault Core — shared types, Maildir operations, and cache management.
//!
//! This crate provides the business logic used by both the Tauri app and
//! the background daemon. Functions take explicit `data_dir` paths instead
//! of depending on Tauri's AppHandle.

pub mod accounts_doc;
pub mod actions;
pub mod abd;
pub mod backoff;
pub mod secret_scrub;
pub mod send;
pub mod store_billing;
pub mod sync_core;
pub mod ai;
pub mod aliases;
pub mod arrival;
pub mod app_db;
pub mod view_eval;
pub mod archive;
pub mod autostart;
pub mod cleanup_rules;
pub mod external_backup;
pub mod clock;
pub mod js_value;
pub mod windows_mailto;
pub mod window_zoom;
pub mod backup;
pub mod banner_text;
pub mod backup_access;
pub mod fetch_mode;
pub mod follow_up;
pub mod fsx;
pub mod log_redact;
pub mod header_cache;
pub mod import_rehome;
pub mod learned_rules;
pub mod learning;
pub mod local_folder;
pub mod maildir;
pub mod message_store;
pub mod notes_to_self;
pub mod ocr_lines;
pub mod export_fetch;
pub mod search_index;
pub mod takeout;
pub mod mail_import;
pub mod mbox_stream;
pub mod transport_switch;
pub mod folder_overlap;
pub mod folder_move;
pub mod vault_eml;
pub mod vault_files;
pub mod vault_flags;
pub mod vault_gap;
pub mod vault_layout;
pub mod vault_dir;
pub mod recipient_split;
pub mod records;
pub mod row_identity;
pub mod disk_listing;
pub mod vault_ops;
pub mod vault_registry;
pub mod op_journal;
pub mod credential_audit;
pub mod bulk;
pub mod bulk_worker;
pub mod bulk_types;
pub mod pgp;
pub mod custody;
pub mod people;
pub mod mime;
pub mod mime_decode;
pub mod mime_types;
pub mod filename_safety;
pub mod imap;
pub mod insights_model;
pub mod interface;
pub mod graph;
pub mod graph_ledger;
pub mod jmap;
pub mod jmap_store;
pub mod keychain;
#[cfg(target_os = "linux")]
pub mod snap_keyring;
pub mod oauth2;
pub mod dns;
pub mod bimi;
pub mod gravatar;
pub mod compose_markup;
pub mod dkim;
pub mod sender_check;
pub mod sync_policy;
pub mod mailbox_policy;
pub mod pipeline;
pub mod presets;
pub mod provider;
pub mod refresh_policy;
pub mod signin_code;
pub mod verification_code;
pub mod body_scan;
pub mod unsubscribe;
pub mod smime;
pub mod smtp;
pub mod compose;
pub mod spellcheck;
pub mod json_doc;
pub mod settings_doc;
pub mod sqlite_meta;
pub mod lifecycle_mail;
pub mod notify_policy;
pub mod transfer_limits;
pub mod transfer_stats;
pub mod tls_pin;
pub mod transfer;
pub mod net;
pub mod net_activity;
pub mod net_log;
pub mod geo_ip;
pub mod guarded_http;
pub mod google_fonts;
pub mod google_fonts_job;
pub mod daemon_ipc;
pub mod transport;
pub mod paths;
pub mod popup_window;
pub mod portable;
pub mod update_track;

pub const BUILD_ID: &str = env!("MAILVAULT_BUILD_ID");

#[cfg(test)]
mod build_id_tests {
    #[test]
    fn the_build_id_is_never_empty() {
        assert!(!super::BUILD_ID.trim().is_empty());
    }
}

pub mod mirror_mutation;

pub mod drafts;

pub mod compose_prep;
pub mod unread_counts;

pub mod backup_schedule;
