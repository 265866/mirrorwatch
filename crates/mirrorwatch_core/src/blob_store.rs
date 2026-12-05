//! `blobs/`: release files and model files, each stored once under its SHA-256 digest,
//! compressed with zstd when that saves enough. A file whose copy is in the bucket may be gone
//! from here, and reads then come from the bucket.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::thread;

use anyhow::{Result, bail};
use object_store::path::Path as ObjectPath;
use tokio::runtime::Handle;
use tokio::task;
use zstd::{Decoder, Encoder, bulk};

use crate::cloud_store::CloudStore;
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
                cloud: None,
            });
        }
        let raw = self.raw_path(digest);
        raw.is_file().then_some(StoredFile {
            path: raw,
            compressed: false,
            cloud: None,
        })
    }

    /// The file with this digest, read from the data disk when it's there, and otherwise from
    /// `cloud`, whose object holds it stored `compressed` or not. `None` when neither has it.
    /// Call it on the runtime, which reads from the bucket run on.
    #[must_use]
    pub fn locate(
        &self,
        digest: Sha256Digest,
        compressed: bool,
        cloud: Option<&CloudStore>,
    ) -> Option<StoredFile> {
        let copy = cloud.and_then(|store| {
            Some(CloudCopy {
                object: store.object(digest),
                store: store.clone(),
                handle: Handle::try_current().ok()?,
            })
        });
        match self.find(digest) {
            Some(local) => Some(StoredFile {
                cloud: copy,
                ..local
            }),
            None => copy.map(|copy| StoredFile {
                path: self.path(digest, compressed),
                compressed,
                cloud: Some(copy),
            }),
        }
    }

    /// Where the file with this digest lives on the data disk, stored `compressed` or not.
    #[must_use]
    pub fn path(&self, digest: Sha256Digest, compressed: bool) -> PathBuf {
        if compressed {
            self.compressed_path(digest)
        } else {
            self.raw_path(digest)
        }
    }

    /// Moves the file at `source`, which holds the file with this digest as stored, into
    /// place on the data disk.
    ///
    /// # Errors
    ///
    /// Fails when the directories can't be made or synced, or the file can't be moved.
    pub fn place(&self, source: &Path, digest: Sha256Digest, compressed: bool) -> Result<()> {
        move_into_place(source, &self.path(digest, compressed))
    }

    /// Deletes the data disk's copy of the file with this digest, once the bucket holds it.
    /// Returns whether there was one.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be deleted, or its directory synced.
    pub fn remove_local(&self, digest: Sha256Digest) -> Result<bool> {
        let Some(local) = self.find(digest) else {
            return Ok(false);
        };
        fs::remove_file(&local.path)?;
        if let Some(parent) = local.path.parent() {
            File::open(parent)?.sync_all()?;
        }
        Ok(true)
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
        move_into_place(&source, &destination)?;
        Ok(record)
    }
}

/// Renames `source` to `destination`, making its directories, and syncs them so the file
/// survives a crash.
fn move_into_place(source: &Path, destination: &Path) -> Result<()> {
    let Some(parent) = destination.parent() else {
        bail!("{} has no parent directory", destination.display());
    };
    fs::create_dir_all(parent)?;
    fs::rename(source, destination)?;
    for directory in parent.ancestors().take(3) {
        File::open(directory)?.sync_all()?;
    }
    Ok(())
}

/// A stored file.
#[derive(Debug, Clone)]
pub struct StoredFile {
    /// Where it is, or would be, on the data disk.
    pub path: PathBuf,
    /// Whether it's zstd-compressed.
    pub compressed: bool,
    /// Its copy in the bucket, read when the data disk doesn't have it.
    pub cloud: Option<CloudCopy>,
}

/// A stored file's object in the bucket.
#[derive(Debug, Clone)]
pub struct CloudCopy {
    store: CloudStore,
    object: ObjectPath,
    handle: Handle,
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
/// It reads the data disk's copy, or the bucket's when the data disk has none, as after the
/// file moved to the bucket only. Reading from the bucket blocks, so call it on a blocking
/// thread.
///
/// # Errors
///
/// Fails when neither copy can be opened, or its zstd decoder can't be set up.
pub fn open_stored(stored: &StoredFile) -> Result<Box<dyn Read + Send>> {
    decode(open_as_stored(stored)?, stored.compressed)
}

/// A reader of the content of `raw`, a stored file's bytes as stored, decompressed on the way
/// when it's stored `compressed`.
///
/// # Errors
///
/// Fails when the zstd decoder can't be set up.
pub fn decode(raw: Box<dyn Read + Send>, compressed: bool) -> Result<Box<dyn Read + Send>> {
    if compressed {
        let mut decoder = Decoder::new(raw)?;
        decoder.window_log_max(WINDOW_LOG)?;
        Ok(Box::new(decoder))
    } else {
        Ok(raw)
    }
}

/// A reader of a stored file's bytes as stored, still compressed when it's stored compressed.
///
/// # Errors
///
/// Fails when neither copy can be opened.
pub fn open_as_stored(stored: &StoredFile) -> Result<Box<dyn Read + Send>> {
    match (File::open(&stored.path), &stored.cloud) {
        (Ok(file), _) => Ok(Box::new(BufReader::with_capacity(1 << 20, file))),
        (Err(error), Some(copy)) if error.kind() == io::ErrorKind::NotFound => {
            copy.store.open_blocking(&copy.handle, &copy.object)
        }
        (Err(error), _) => {
            Err(anyhow::Error::from(error)
                .context(format!("couldn't open {}", stored.path.display())))
        }
    }
}
