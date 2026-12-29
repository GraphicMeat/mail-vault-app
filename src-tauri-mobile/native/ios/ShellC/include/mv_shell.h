// MailVault mobile: the shell's C exports Background.swift calls (src-tauri-mobile/src/background.rs).
// Declared here, in C, so Swift calls them with the C calling convention. The definitions are in
// the shell's Rust library, linked into the app.
#ifndef MV_SHELL_H
#define MV_SHELL_H

#include <stdint.h>

// One background run inside budget_ms (counted from the call). Answers {channel, notes, commit?}
// JSON; free it with mv_free_string. Blocks: call it off the main thread.
char *mv_background_fetch(uint32_t budget_ms);
// The app just left the front: marks the engine as away, then one run as mv_background_fetch.
char *mv_background_continue(uint32_t budget_ms);
// The app icon's count now (0 while the badge is off); -1 when no engine is open or it could not
// answer (leave the badge as it is). Reads the database: call it off the main thread.
int64_t mv_badge_count(void);
// The run that answered `token` had its notes posted: its mail counts as notified.
void mv_background_commit(const char *token);
// The OS is ending the background task: the download in flight stops. Returns at once.
void mv_background_stop(void);
// The network as NWPathMonitor sees it: constrained is Low Data Mode (every download waits),
// expensive is cellular or a hotspot (attachments wait). Returns at once.
void mv_set_network(_Bool constrained, _Bool expensive);
// Whether the engine still has offline mail to download (the processing task is asked for again
// at once). False when no engine is open.
_Bool mv_offline_pending(void);
// The snoozed mail's reminders to schedule: {reminders: [{id, at, title, body, accountId, folder}],
// sound} JSON (`at` in Unix ms; none while notifications are off); free it with mv_free_string.
// Reads the database: call it off the main thread.
char *mv_snooze_reminders(void);
// Frees a string an mv_* call answered (mv_background_fetch, mv_store_verify, mv_store_account_token).
void mv_free_string(char *s);
// A new scene was opened with a mailto: or mailvault: URL.
void mv_scene_link(const char *href);
// A notification was tapped; `json` is its payload {accountId, folder, uid?}.
void mv_notification_tapped(const char *json);
// The system languages, most preferred first, comma separated.
void mv_set_languages(const char *csv);
// One store transaction to the engine (src-tauri-mobile/src/store.rs): `json` is
// {platform, jws, productId?, restore?, appTransaction?}. Answers {answered, premium | code} JSON;
// finish the transaction only when `answered`. Free it with mv_free_string. Blocks: call it off
// the main thread.
char *mv_store_verify(const char *json);
// The StoreKit appAccountToken of this install's purchases (the UUID the billing server made for its
// anonymous account; asks for one when there is none), "" when the server cannot be reached. Free it with mv_free_string. Blocks: call it off the main thread.
char *mv_store_account_token(void);
// Perf-gate builds keep `runner` (the device check's run with no BGTask); others drop it.
void mv_set_device_check_runner(void (*runner)(void));

#endif
