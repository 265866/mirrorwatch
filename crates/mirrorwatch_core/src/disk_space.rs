//! Free space on the data disk.

use std::path::Path;

use anyhow::Result;
use rustix::fs;

/// Bytes an unprivileged process can still write on the file system that holds `path`.
///
/// # Errors
///
/// Fails when the file system can't be queried, such as when `path` doesn't exist.
pub fn free_bytes(path: &Path) -> Result<u64> {
    let stats = fs::statvfs(path)?;
    Ok(stats.f_bavail.saturating_mul(stats.f_frsize))
}

/// A number of bytes as decimal gigabytes with one decimal, for alerts.
#[must_use]
pub fn gigabytes(bytes: u64) -> String {
    let tenths = bytes / 100_000_000;
    format!("{}.{} GB", tenths / 10, tenths % 10)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_space_is_readable_for_a_real_directory() {
        let dir = tempfile::tempdir().unwrap();
        assert!(
            free_bytes(dir.path()).is_ok(),
            "statvfs should work on a temporary directory"
        );
        assert!(
            free_bytes(&dir.path().join("missing")).is_err(),
            "a missing path fails"
        );
    }

    #[test]
    fn gigabytes_round_down_to_a_tenth() {
        assert_eq!(gigabytes(52_190_000_000), "52.1 GB", "decimal gigabytes");
        assert_eq!(gigabytes(0), "0.0 GB", "zero");
    }
}
