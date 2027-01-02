//! The switch between today's interface and the one built with Blood. The choice itself is `mailvault_core::interface`.
//!
//! Blood is a second program in this bundle. It takes this process over before a window, a lock or the daemon exists, so
//! there is one Dock icon and never two interfaces at once. To come back it writes the choice and opens MailVault anew.

use mailvault_core::interface as choice;
use std::path::PathBuf;

/// Blood's program, where it can run: an installed copy on a Mac with Apple silicon and macOS 15, not from the App Store.
fn program() -> Option<PathBuf> {
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) || cfg!(feature = "appstore") || mailvault_core::paths::portable_root().is_some() {
        return None;
    }
    let path = std::env::current_exe().ok()?.with_file_name(choice::PROGRAM);
    (path.is_file() && macos_major() >= 15).then_some(path)
}

#[cfg(target_os = "macos")]
fn macos_major() -> u32 {
    let mut text = [0u8; 32];
    let mut len = text.len();
    // SAFETY: `len` is the room in `text`; the call writes at most that many bytes.
    let ok = unsafe { libc::sysctlbyname(c"kern.osproductversion".as_ptr(), text.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) } == 0;
    if ok { major(&String::from_utf8_lossy(&text[..len])) } else { 0 }
}
#[cfg(not(target_os = "macos"))]
fn macos_major() -> u32 {
    0
}
#[cfg(any(target_os = "macos", test))]
fn major(version: &str) -> u32 {
    version.split('.').next().and_then(|n| n.trim_end_matches('\0').parse().ok()).unwrap_or(0)
}

#[cfg(target_os = "macos")]
static TO_UPDATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Whether Blood sent the person here to install an update.
#[cfg(all(target_os = "macos", feature = "sparkle"))]
pub(crate) fn to_update() -> bool {
    TO_UPDATE.load(std::sync::atomic::Ordering::Relaxed)
}

/// First thing in `main`. Returns when today's interface is to open.
pub(crate) fn hand_over_to_blood() {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt;
        if std::env::var_os("TAURI_WEBVIEW_AUTOMATION").is_some() {
            return;
        }
        let Ok(data) = mailvault_core::paths::app_data_dir() else { return };
        if choice::opens_to_update(&data) {
            TO_UPDATE.store(true, std::sync::atomic::Ordering::Relaxed);
            return;
        }
        let program = program();
        if choice::hands_over(&data, program.is_some()) {
            if let Some(program) = program {
                open_vault_folder(&data);
                let why = std::process::Command::new(program).exec();
                eprintln!("Blood does not start: {why}");
            }
            let _ = choice::choose(&data, false);
        }
    }
}

/// Mail kept in a folder the person chose: the sandbox opens it only for a process that opened its bookmark. Blood and its
/// daemon are this process and its child, so what is opened here stays open for them (seen in a signed app); Blood opens none.
#[cfg(target_os = "macos")]
fn open_vault_folder(data: &std::path::Path) {
    use crate::external_location::{get_external_location, resolve_external_location, SLOT_VAULT};
    if get_external_location(data, SLOT_VAULT).status != "not_configured" {
        if let Err(why) = resolve_external_location(data, SLOT_VAULT) {
            eprintln!("The mail storage folder does not open: {why}");
        }
    }
}

#[derive(serde::Serialize)]
pub(crate) struct State {
    available: bool,
    blood: bool,
}

#[tauri::command]
pub(crate) fn interface_state() -> State {
    let blood = mailvault_core::paths::app_data_dir().is_ok_and(|data| choice::is_blood(&data));
    State { available: program().is_some(), blood }
}

/// Remembers the choice and starts again with it.
#[tauri::command(async)]
pub(crate) fn interface_choose(app: tauri::AppHandle, blood: bool) -> Result<(), String> {
    if blood && program().is_none() {
        return Err("Blood is not in this copy of MailVault".into());
    }
    let data = mailvault_core::paths::app_data_dir().map_err(|e| e.to_string())?;
    choice::choose(&data, blood).map_err(|e| e.to_string())?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::major;

    #[test]
    fn the_major_version_of_macos() {
        assert_eq!(major("15.0\0"), 15);
        assert_eq!(major("27.3.1"), 27);
        assert_eq!(major("26\0"), 26);
        assert_eq!(major(""), 0);
    }
}
