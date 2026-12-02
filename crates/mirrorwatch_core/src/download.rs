//! Streams a response body into a temporary file while hashing it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::{fs, process};

use anyhow::{Result, bail};
use reqwest::Response;
use sha1::Sha1;
use sha2::Sha256;
use tokio::fs::File;
use tokio::io::BufWriter;

use crate::sha256_digest::Sha256Digest;

/// A downloaded file, still under the temporary directory. Dropping it deletes the file.
#[derive(Debug)]
pub struct Download {
    path: Option<PathBuf>,
    /// Its size in bytes.
    pub size: u64,
    /// Its SHA-256 digest.
    pub sha256: Sha256Digest,
    /// Its git blob id, the SHA-1 of `blob <size>\0` and the content, when the size was known
    /// before the download. Hugging Face names small files by it.
    pub git_blob_sha1: Option<String>,
}

impl Download {
    /// Where the file is.
    #[must_use]
    pub fn path(&self) -> &Path {
        self.path.as_deref().unwrap_or(Path::new(""))
    }

    /// Takes the file over: dropping the `Download` no longer deletes it.
    #[must_use]
    pub fn into_path(mut self) -> PathBuf {
        self.path.take().unwrap_or_default()
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        if let Some(path) = self.path.take()
            && let Err(error) = fs::remove_file(&path)
        {
            tracing::warn!(path = %path.display(), %error, "couldn't delete a temporary download");
        }
    }
}

/// A file under the temporary directory that deletes itself unless the download finishes.
#[derive(Debug)]
struct Partial(Option<PathBuf>);

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(path) = self.0.take()
            && let Err(error) = fs::remove_file(&path)
        {
            tracing::warn!(path = %path.display(), %error, "couldn't delete a partial download");
        }
    }
}

static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(0);

/// A fresh path under `dir`, unique within this process. The directory is emptied at start.
#[must_use]
pub fn temporary_path(dir: &Path, extension: &str) -> PathBuf {
    let number = NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed);
    dir.join(format!("{}-{number}.{extension}", process::id()))
}

/// Whether a download also computes the git blob id, which costs a second hash.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitBlobId {
    /// Compute it. It needs the size before the download, so it's computed only with one.
    Compute,
    /// Skip it.
    Skip,
}

/// Writes `response`'s body to a new file under `dir`, hashing it on the way.
///
/// `known_size` is the size the site listed. When given, a body of another size fails.
///
/// # Errors
///
/// Fails when the file can't be written, the connection breaks, or the size differs from
/// `known_size`.
pub async fn download(
    response: Response,
    dir: &Path,
    known_size: Option<u64>,
    git_blob_id: GitBlobId,
) -> Result<Download> {
    use futures::StreamExt as _;
    use sha2::Digest as _;
    use tokio::io::AsyncWriteExt as _;

    let path = temporary_path(dir, "part");
    let mut partial = Partial(Some(path.clone()));
    let mut file = BufWriter::with_capacity(1 << 20, File::create(&path).await?);
    let mut sha256 = Sha256::new();
    let mut sha1 = known_size
        .filter(|_| git_blob_id == GitBlobId::Compute)
        .map(|size| {
            let mut hasher = Sha1::new();
            hasher.update(format!("blob {size}\0").as_bytes());
            hasher
        });
    let mut size: u64 = 0;
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(reqwest::Error::without_url)?;
        sha256.update(&chunk);
        if let Some(hasher) = sha1.as_mut() {
            hasher.update(&chunk);
        }
        size += u64::try_from(chunk.len())?;
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    file.into_inner().sync_all().await?;
    if let Some(expected) = known_size
        && expected != size
    {
        bail!("the download has {size} bytes, not the {expected} the site listed");
    }
    partial.0 = None;
    Ok(Download {
        path: Some(path),
        size,
        sha256: Sha256Digest::from_bytes(sha256.finalize().into()),
        git_blob_sha1: sha1.map(|hasher| hex(&hasher.finalize())),
    })
}

/// Lowercase hex of `bytes`.
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        if write!(text, "{byte:02x}").is_err() {
            break;
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_is_lowercase_and_padded() {
        assert_eq!(hex(&[0x00, 0x0a, 0xff]), "000aff", "two digits per byte");
    }
}
