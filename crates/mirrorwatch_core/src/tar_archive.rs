//! A `.tar` of stored files, such as a release's assets or a model revision's files, streamed as
//! it's written, so no file is held in memory.

use std::io::{self, Read, Write};
use std::mem;

use anyhow::{Result, bail};
use axum::body::Bytes;
use futures::stream::{self, BoxStream};
use tar::{Builder, EntryType, Header};
use tokio::sync::mpsc::{self, Sender};
use tokio::task;

use crate::blob_store::{self, StoredFile};

/// The bytes sent to the client at a time.
const CHUNK: usize = 64 << 10;

/// The chunks written ahead of the client. With [`CHUNK`], this bounds what one download holds.
const CHUNKS_AHEAD: usize = 4;

/// The permissions every entry gets: readable by all, writable by the owner.
const FILE_MODE: u32 = 0o644;

/// Files to put in a `.tar`, in order.
#[derive(Debug, Clone, Default)]
pub struct TarArchive {
    entries: Vec<TarEntry>,
}

/// One file of a [`TarArchive`].
#[derive(Debug, Clone)]
struct TarEntry {
    path: String,
    stored: StoredFile,
    size: u64,
    modified: u64,
}

/// `path` as a path inside a `.tar` that can't leave the directory it's unpacked in: parts
/// split by `/`, none empty, `.` or `..`, and no NUL, `\` or `:`, which some systems read as a
/// separator or a drive.
///
/// # Errors
///
/// Fails on any other path.
pub fn checked_entry_path(path: &str) -> Result<&str> {
    let unsafe_part =
        |part: &str| matches!(part, "" | "." | "..") || part.contains(['\0', '\\', ':']);
    if path.split('/').any(unsafe_part) {
        bail!("{path:?} isn't a safe path inside an archive");
    }
    Ok(path)
}

impl TarArchive {
    /// An empty archive.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds the file stored at `stored`, `size` bytes once decompressed, as `path`, modified at
    /// `modified` seconds after the Unix epoch.
    ///
    /// # Errors
    ///
    /// Fails when `path` could leave the directory the archive is unpacked in.
    pub fn add(&mut self, path: &str, stored: StoredFile, size: u64, modified: u64) -> Result<()> {
        self.entries.push(TarEntry {
            path: checked_entry_path(path)?.to_owned(),
            stored,
            size,
            modified,
        });
        Ok(())
    }

    /// Whether it holds no file.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The archive's bytes, written on a blocking thread a few chunks ahead of the reader. When a
    /// file can't be read, or isn't the size recorded for it, the stream ends with an error
    /// instead of ending cleanly, so the client sees a broken download, not a short archive.
    /// Dropping the stream, as when the client goes away, stops the writing.
    pub fn stream(self) -> BoxStream<'static, io::Result<Bytes>> {
        blocking_stream("a .tar download", move |writer| self.write(writer))
    }

    fn write(self, writer: ChunkWriter) -> io::Result<()> {
        let mut builder = Builder::new(writer);
        for entry in self.entries {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Regular);
            header.set_size(entry.size);
            header.set_mode(FILE_MODE);
            header.set_mtime(entry.modified);
            let content = blob_store::open_stored(&entry.stored).map_err(io::Error::other)?;
            let exact = ExactSize {
                inner: content,
                remaining: entry.size,
                path: &entry.path,
            };
            builder.append_data(&mut header, &entry.path, exact)?;
        }
        builder.into_inner()?.flush()
    }
}

/// One stored file's content, `size` bytes, read on a blocking thread a few chunks ahead of the
/// client, from the data disk or the bucket and decompressed on the way. A file that can't be
/// read, or isn't `size` bytes, ends the stream with an error, as [`TarArchive::stream`] does.
pub fn stream_stored(stored: StoredFile, size: u64) -> BoxStream<'static, io::Result<Bytes>> {
    blocking_stream("a download", move |mut writer| {
        let content = blob_store::open_stored(&stored).map_err(io::Error::other)?;
        let mut exact = ExactSize {
            inner: content,
            remaining: size,
            path: &stored.path.display().to_string(),
        };
        io::copy(&mut exact, &mut writer)?;
        writer.flush()
    })
}

/// The bytes `write` writes, on a blocking thread, a few chunks ahead of the reader. When it
/// fails, the stream ends with the error rather than cleanly, so the client sees a broken
/// download. Dropping the stream, as when the client goes away, stops the writing.
fn blocking_stream(
    what: &'static str,
    write: impl FnOnce(ChunkWriter) -> io::Result<()> + Send + 'static,
) -> BoxStream<'static, io::Result<Bytes>> {
    use futures::StreamExt as _;

    let (sender, receiver) = mpsc::channel(CHUNKS_AHEAD);
    task::spawn_blocking(move || {
        let writer = ChunkWriter {
            sender: sender.clone(),
            buffer: Vec::with_capacity(CHUNK),
        };
        if let Err(error) = write(writer) {
            tracing::warn!(%error, "{what} failed");
            if sender
                .blocking_send(Err(io::Error::other(error.to_string())))
                .is_err()
            {
                tracing::debug!("the client left before the error reached it");
            }
        }
    });
    stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|chunk| (chunk, receiver))
    })
    .boxed()
}

/// Collects what the `.tar` writer writes into chunks and sends each to the stream, waiting
/// while the client is [`CHUNKS_AHEAD`] behind.
struct ChunkWriter {
    sender: Sender<io::Result<Bytes>>,
    buffer: Vec<u8>,
}

impl ChunkWriter {
    fn send(&mut self) -> io::Result<()> {
        let chunk = mem::replace(&mut self.buffer, Vec::with_capacity(CHUNK));
        self.sender
            .blocking_send(Ok(Bytes::from(chunk)))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "the client went away"))
    }
}

impl Write for ChunkWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(data);
        if self.buffer.len() >= CHUNK {
            self.send()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        self.send()
    }
}

/// Reads exactly `remaining` bytes from `inner`, failing when it ends sooner or goes on past
/// them, since the `.tar` header already promised that size.
struct ExactSize<'path, R> {
    inner: R,
    remaining: u64,
    path: &'path str,
}

impl<R: Read> Read for ExactSize<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 {
            let mut probe = [0_u8; 1];
            return match self.inner.read(&mut probe)? {
                0 => Ok(0),
                _ => Err(io::Error::other(format!(
                    "{} is longer than recorded",
                    self.path
                ))),
            };
        }
        let limit = usize::try_from(self.remaining)
            .map_or(buffer.len(), |remaining| remaining.min(buffer.len()));
        let Some(window) = buffer.get_mut(..limit) else {
            return Ok(0);
        };
        let read = self.inner.read(window)?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!("{} is shorter than recorded", self.path),
            ));
        }
        self.remaining = self
            .remaining
            .saturating_sub(u64::try_from(read).unwrap_or(u64::MAX));
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_paths_stay_inside_the_archive() {
        for safe in ["model.safetensors", "sub/dir/file.bin", "v1.0-linux.tar.gz"] {
            assert!(checked_entry_path(safe).is_ok(), "{safe:?} is safe");
        }
        for bad in [
            "../escape",
            "a/../../b",
            "/etc/passwd",
            "",
            "a//b",
            "./a",
            "a/",
            "C:/Windows",
            "a\\..\\b",
            "nul\0byte",
        ] {
            assert!(checked_entry_path(bad).is_err(), "{bad:?} should fail");
        }
    }

    #[test]
    fn a_file_must_be_its_recorded_size() {
        let mut out = Vec::new();
        let exact = ExactSize {
            inner: &b"hello"[..],
            remaining: 5,
            path: "a",
        };
        io::copy(&mut { exact }, &mut out).unwrap();
        assert_eq!(out, b"hello", "the whole file");
        let short = ExactSize {
            inner: &b"hell"[..],
            remaining: 5,
            path: "a",
        };
        assert!(
            io::copy(&mut { short }, &mut io::sink()).is_err(),
            "too short"
        );
        let long = ExactSize {
            inner: &b"hello!"[..],
            remaining: 5,
            path: "a",
        };
        assert!(
            io::copy(&mut { long }, &mut io::sink()).is_err(),
            "too long"
        );
    }
}
