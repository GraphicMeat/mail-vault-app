//! A running Focus session holds new-mail notifications: background.rs posts nothing and keeps its
//! watermarks, so the first run after it announces the mail. The session is the page's
//! (src/stores/focusStore.js), kept in `sharedSettings` under the store's name, so it is here to
//! read while the app is closed.
use crate::db::Shared;
use crate::settings::SHARED_SETTINGS;
use rusqlite::OptionalExtension;

/// True while a session runs. One that ran out with the app closed no longer holds anything.
pub(crate) fn holding(shared: &Shared) -> bool {
    let ends_at = shared.read(|c| {
        c.query_row(
            "SELECT json_extract(value, '$.\"mailvault-focus\".state.endsAt') FROM settings WHERE key = ?1 AND json_valid(value)",
            [SHARED_SETTINGS],
            |r| r.get::<_, rusqlite::types::Value>(0),
        )
        .optional()
    });
    matches!(ends_at, Ok(Some(rusqlite::types::Value::Integer(end))) if end > crate::compose::now_ms())
}
