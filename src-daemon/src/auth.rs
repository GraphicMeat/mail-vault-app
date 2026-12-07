use rand::Rng;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use tracing::info;

/// Length of the raw token in bytes (256-bit).
const TOKEN_BYTES: usize = 32;

/// A fresh random 256-bit session token, hex-encoded.
///
/// The token is a per-run session credential: every daemon start makes a new
/// one and holds it only in memory (`DaemonState::token`), so a token is never
/// valid across a daemon restart. The app reads it from the file
/// `write_token_file` leaves beside the socket.
pub fn new_session_token() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    rand::rng().fill(&mut bytes);
    hex::encode(&bytes)
}

/// Make a new session token and publish it at `path` (see `write_token_file`).
/// Unix daemons call this once per start, after the singleton lock is held.
#[cfg_attr(windows, allow(dead_code))]
pub fn issue_session_token(path: &Path) -> io::Result<String> {
    let token = new_session_token();
    write_token_file(path, &token)?;
    Ok(token)
}

/// Windows: the token file `server::run` publishes this run's token to, once
/// `first_pipe_instance` has made this daemon the only one. Windows has no
/// singleton before that point, and a second daemon that writes its token and
/// then loses the pipe race would leave the file naming a token the live daemon
/// does not hold. Unset in tests, so a test server never touches the real file.
#[cfg(windows)]
pub static TOKEN_FILE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Replace `path` with `token`, atomically: the bytes go to a temp file in
/// the same directory, created owner-only (0600) from the start, flushed, then
/// renamed over `path`. A reader therefore sees either the previous run's
/// whole token or this run's, never a partial one. The parent directory is
/// restricted to the owner (0700).
///
/// Windows has no mode bits. The file sits in `%USERPROFILE%\.mailvault`,
/// whose default ACL is the user alone, and the pipe's own default ACL grants
/// the creating user, so the guarantee the modes make on unix is already the
/// platform default there.
pub fn write_token_file(path: &Path, token: &str) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "token path has no parent"))?;
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("token");
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let _ = fs::remove_file(&tmp); // a leftover from a crashed run with a reused pid
    let written = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        #[cfg(unix)]
        {
            // `mode` is filtered by the umask; pin it before the rename.
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    info!("Issued a new daemon session token at {:?}", path);
    Ok(())
}

/// Token check that takes the same time whatever the tokens hold. Both sides
/// are hashed first, so the compare always runs over 32 bytes and the length
/// of the expected token is not observable; the digests are then compared
/// with `fixed_time_eq`, never with `==` (whose slice compare may stop at the
/// first differing byte).
pub fn validate_token(expected: &str, provided: &str) -> bool {
    let expected_hash = Sha256::digest(expected.as_bytes());
    let provided_hash = Sha256::digest(provided.as_bytes());
    fixed_time_eq(expected_hash.as_slice(), provided_hash.as_slice())
}

/// Constant-time equality of two byte strings of the same length: XOR every
/// pair and OR the results together, with no early exit, so the time spent
/// does not depend on where (or whether) they differ. `black_box` keeps the
/// optimizer from turning the fold back into a short-circuiting compare.
/// Unequal lengths are unequal (the lengths are public here: both are digests).
fn fixed_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// Encode raw bytes to hex string.
mod hex {
    pub fn encode(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("mailvault-test-auth-{tag}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn every_start_issues_a_fresh_token_and_replaces_the_file() {
        let dir = scratch("fresh");
        let path = dir.join("mv.token");

        let first = issue_session_token(&path).unwrap();
        assert_eq!(first.len(), TOKEN_BYTES * 2);
        assert_eq!(fs::read_to_string(&path).unwrap(), first);

        let second = issue_session_token(&path).unwrap();
        assert_eq!(second.len(), TOKEN_BYTES * 2);
        assert_ne!(first, second, "a restart must never reuse the previous run's token");
        assert_eq!(fs::read_to_string(&path).unwrap(), second, "the file holds only the current run's token");
        assert!(!validate_token(&second, &first), "the previous run's token no longer authenticates");

        let leftovers: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(leftovers, vec![std::ffi::OsString::from("mv.token")], "no temp file is left behind");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_validate_token() {
        assert!(validate_token("abc123", "abc123"));
        assert!(!validate_token("abc123", "abc124"));
        assert!(!validate_token("abc123", "abc12"));
        assert!(!validate_token("abc123", ""));
        let token = new_session_token();
        assert!(validate_token(&token, &token.clone()));
        let mut flipped = token.clone().into_bytes();
        let last = flipped.len() - 1;
        flipped[last] = if flipped[last] == b'0' { b'1' } else { b'0' };
        assert!(!validate_token(&token, std::str::from_utf8(&flipped).unwrap()));
    }

    #[test]
    fn fixed_time_eq_accepts_equal_and_rejects_unequal_bytes() {
        assert!(fixed_time_eq(&[1, 2, 3], &[1, 2, 3]));
        assert!(fixed_time_eq(&[], &[]));
        assert!(!fixed_time_eq(&[1, 2, 3], &[1, 2, 4]));
        assert!(!fixed_time_eq(&[0, 2, 3], &[1, 2, 3]));
        assert!(!fixed_time_eq(&[1, 2, 3], &[1, 2]));
    }

    #[cfg(unix)]
    #[test]
    fn test_token_file_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch("perms");
        let path = dir.join("mv.token");

        for _ in 0..2 {
            issue_session_token(&path).unwrap();

            let meta = fs::metadata(&path).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);

            let dir_meta = fs::metadata(&dir).unwrap();
            assert_eq!(dir_meta.permissions().mode() & 0o777, 0o700);
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
