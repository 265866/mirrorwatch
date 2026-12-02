//! `blobs/`: release files and model files, each stored once under its SHA-256 digest,
//! compressed with zstd when that saves enough.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::thread;

use anyhow::{Result, bail};
use tokio::task;
use zstd::{Decoder, Encoder, bulk};

use crate::database::BlobRecord;
use crate::download::{self, Download};
use crate::sha256_digest::Sha256Digest;

/// The bytes of a file the compressibility check reads.
const SAMPLE_BYTES: usize = 8 << 20;

/// The most a sample may keep, in percent, for the whole file to be compressed. Release
/// archives and installers are compressed already, and stay as they are.
const SAMPLE_MAX_PERCENT: usize = 97;

/// The most the compressed file may keep, in percent, to be stored in place of the original.
const STORED_MAX_PERCENT: u64 = 95;

/// The zstd window, 128 MiB, so long-distance matching finds repeats across a large file. A
/// standard `zstd -d` reads it without `--long`.
const WINDOW_LOG: u32 = 27;

/// The content-addressed store under `<data>/blobs`.
#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
    temporary: PathBuf,
    zstd_level: i32,
}

impl BlobStore {
    /// The store under `data_dir`, compressing at `zstd_level`.
    #[must_use]
    pub fn new(data_dir: &Path, zstd_level: i32) -> Self {
        Self {
            root: data_dir.join("blobs").join("sha256"),
            temporary: data_dir.join("tmp"),
            zstd_level,
        }
    }

    /// Where downloads wait before they're stored. It shares the store's file system, so a
    /// finished file moves in by rename.
    #[must_use]
    pub fn temporary_dir(&self) -> &Path {
        &self.temporary
    }

    /// Empties the temporary directory, which only a stopped download leaves files in.
    ///
    /// # Errors
    ///
    /// Fails when the directory can't be created or emptied.
    pub fn clear_temporary(&self) -> Result<()> {
        if self.temporary.exists() {
            fs::remove_dir_all(&self.temporary)?;
        }
        fs::create_dir_all(&self.temporary)?;
        Ok(())
    }

    /// Where the file with this digest lives, stored as is.
    fn raw_path(&self, digest: Sha256Digest) -> PathBuf {
        let hex = digest.to_string();
        self.root.join(&hex[..2]).join(&hex[2..4]).join(hex)
    }

    /// Where the file with this digest lives, compressed.
    fn compressed_path(&self, digest: Sha256Digest) -> PathBuf {
        let mut path = self.raw_path(digest).into_os_string();
        path.push(".zst");
        PathBuf::from(path)
    }

    /// The stored file with this digest and whether it's compressed, if there is one.
    #[must_use]
    pub fn find(&self, digest: Sha256Digest) -> Option<StoredFile> {
        let compressed = self.compressed_path(digest);
        if compressed.is_file() {
            return Some(StoredFile {
                path: compressed,
                compressed: true,
            });
        }
        let raw = self.raw_path(digest);
        raw.is_file().then_some(StoredFile {
            path: raw,
            compressed: false,
        })
    }

    /// Stores a download under its digest and returns what was stored. A file already stored
    /// isn't stored again.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be read, compressed or moved into place.
    pub async fn insert(&self, download: Download) -> Result<BlobRecord> {
        let sha256 = download.sha256;
        let size = download.size;
        if let Some(existing) = self.find(sha256) {
            return Ok(BlobRecord {
                sha256,
                size,
                stored_size: fs::metadata(&existing.path)?.len(),
                compressed: existing.compressed,
            });
        }
        let store = self.clone();
        task::spawn_blocking(move || store.insert_blocking(download)).await?
    }

    fn insert_blocking(&self, download: Download) -> Result<BlobRecord> {
        let sha256 = download.sha256;
        let size = download.size;
        let compressed = compress_if_worthwhile(download.path(), &self.temporary, self.zstd_level)?;
        let record = match &compressed {
            Some(path) => BlobRecord {
                sha256,
                size,
                stored_size: fs::metadata(path)?.len(),
                compressed: true,
            },
            None => BlobRecord {
                sha256,
                size,
                stored_size: size,
                compressed: false,
            },
        };
        let (source, destination) = match compressed {
            Some(path) => (path, self.compressed_path(sha256)),
            None => (download.into_path(), self.raw_path(sha256)),
        };
        let Some(parent) = destination.parent() else {
            bail!("{} has no parent directory", destination.display());
        };
        fs::create_dir_all(parent)?;
        fs::rename(&source, &destination)?;
        for directory in parent.ancestors().take(3) {
            File::open(directory)?.sync_all()?;
        }
        Ok(record)
    }
}

/// A stored file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredFile {
    /// Where it is.
    pub path: PathBuf,
    /// Whether it's zstd-compressed.
    pub compressed: bool,
}

/// Compresses `source` into a new file under `temporary` and returns it, or returns `None`
/// when compression wouldn't save enough to be worth it.
fn compress_if_worthwhile(source: &Path, temporary: &Path, level: i32) -> Result<Option<PathBuf>> {
    let mut sample = Vec::with_capacity(SAMPLE_BYTES);
    File::open(source)?
        .take(u64::try_from(SAMPLE_BYTES)?)
        .read_to_end(&mut sample)?;
    if sample.is_empty() {
        return Ok(None);
    }
    let compressed_sample = bulk::compress(&sample, level)?;
    if compressed_sample.len() * 100 > sample.len() * SAMPLE_MAX_PERCENT {
        return Ok(None);
    }
    let destination = download::temporary_path(temporary, "zst");
    let result = compress_file(source, &destination, level);
    let raw_size = fs::metadata(source)?.len();
    match result {
        Ok(stored_size) if stored_size * 100 <= raw_size * STORED_MAX_PERCENT => {
            Ok(Some(destination))
        }
        Ok(_) => {
            fs::remove_file(&destination)?;
            Ok(None)
        }
        Err(error) => {
            if destination.exists() {
                fs::remove_file(&destination)?;
            }
            Err(error)
        }
    }
}

/// Compresses `source` into `destination` and returns the compressed size.
fn compress_file(source: &Path, destination: &Path, level: i32) -> Result<u64> {
    let threads = thread::available_parallelism().map_or(1, |count| count.get().min(4));
    let mut encoder = Encoder::new(File::create(destination)?, level)?;
    encoder.multithread(u32::try_from(threads)?)?;
    encoder.long_distance_matching(true)?;
    encoder.window_log(WINDOW_LOG)?;
    io::copy(
        &mut BufReader::with_capacity(1 << 20, File::open(source)?),
        &mut encoder,
    )?;
    let file = encoder.finish()?;
    file.sync_all()?;
    let stored = file.metadata()?.len();
    if stored == 0 {
        bail!("zstd wrote an empty file");
    }
    Ok(stored)
}

/// Decompresses or copies a stored file's content into `sink`, for tests and later tools.
///
/// # Errors
///
/// Fails when the file can't be read or isn't valid zstd.
pub fn read_stored(stored: &StoredFile, sink: &mut impl Write) -> Result<u64> {
    Ok(io::copy(&mut open_stored(stored)?, sink)?)
}

/// A reader of a stored file's content, decompressed on the way when it's stored compressed.
///
/// # Errors
///
/// Fails when the file can't be opened, or its zstd decoder can't be set up.
pub fn open_stored(stored: &StoredFile) -> Result<Box<dyn Read + Send>> {
    let file = File::open(&stored.path)?;
    if stored.compressed {
        let mut decoder = Decoder::new(file)?;
        decoder.window_log_max(WINDOW_LOG)?;
        Ok(Box::new(decoder))
    } else {
        Ok(Box::new(BufReader::new(file)))
    }
}
