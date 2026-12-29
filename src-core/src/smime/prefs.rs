//! The two S/MIME choices of the settings screen. Kept beside the certificates, not with the app's
//! other settings: the one that builds or checks a mail (daemon or phone engine) reads them there.

use serde::{Deserialize, Serialize};
use std::path::Path;

pub const FILE: &str = "smime-prefs.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    /// An encrypted mail carries its subject inside only.
    pub hide_subject: bool,
    /// Ask a signer's issuer whether the certificate was withdrawn ([`super::withdrawn`]).
    pub check_withdrawn: bool,
}

/// Both off where nothing was chosen, or the file does not read.
pub fn load(dir: &Path) -> Prefs {
    std::fs::read(dir.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save(dir: &Path, prefs: Prefs) -> Result<(), String> {
    let text = serde_json::to_vec(&prefs).map_err(|e| e.to_string())?;
    crate::fsx::write_atomic(&dir.join(FILE), &text).map_err(|e| format!("Failed to keep the setting: {e}"))
}
