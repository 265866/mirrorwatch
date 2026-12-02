//! Free space on the data disk.

use std::fs;
use std::path::Path;

use anyhow::Result;
use rustix::fs as vfs;

/// Bytes an unprivileged process can still write on the file system that holds `path`.
///
/// # Errors
///
/// Fails when the file system can't be queried, such as when `path` doesn't exist.
pub fn free_bytes(path: &Path) -> Result<u64> {
    let stats = vfs::statvfs(path)?;
    Ok(stats.f_bavail.saturating_mul(stats.f_frsize))
}

/// The size of the file system that holds `path`.
///
/// # Errors
///
/// Fails when the file system can't be queried.
pub fn total_bytes(path: &Path) -> Result<u64> {
    let stats = vfs::statvfs(path)?;
    Ok(stats.f_blocks.saturating_mul(stats.f_frsize))
}

/// The bytes the files under `path` take, counting each file's apparent size. Entries that
/// can't be read are skipped, so a file removed mid-walk doesn't fail it.
#[must_use]
pub fn directory_bytes(path: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut pending = vec![path.to_owned()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file()
                && let Ok(metadata) = entry.metadata()
            {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    total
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
    fn directory_bytes_add_up_nested_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        fs::write(dir.path().join("one"), [0_u8; 10]).unwrap();
        fs::write(dir.path().join("a/b/two"), [0_u8; 32]).unwrap();
        assert_eq!(directory_bytes(dir.path()), 42, "both files, at any depth");
        assert_eq!(
            directory_bytes(&dir.path().join("missing")),
            0,
            "a missing directory is empty"
        );
    }

    #[test]
    fn gigabytes_round_down_to_a_tenth() {
        assert_eq!(gigabytes(52_190_000_000), "52.1 GB", "decimal gigabytes");
        assert_eq!(gigabytes(0), "0.0 GB", "zero");
    }
}
