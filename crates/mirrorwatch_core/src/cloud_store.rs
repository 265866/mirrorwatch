//! An S3-compatible bucket that holds a copy of each stored file, encrypted with age before it
//! leaves, under a name the bucket's owner can't trace back to the file.

use std::collections::HashMap;
use std::fmt::{self, Debug, Formatter};
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::Path as FsPath;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use std::{iter, thread};

use age::pq::{Identity, Recipient};
use age::secrecy::ExposeSecret as _;
use age::{Decryptor, Encryptor};
use anyhow::{Context as _, Result, bail};
use hmac::{Hmac, KeyInit as _, Mac as _};
use object_store::aws::AmazonS3Builder;
use object_store::buffered::BufWriter;
use object_store::path::Path;
use object_store::{ObjectStore, ObjectStoreExt as _};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::runtime::Handle;
use tokio::sync::{Mutex, MutexGuard};
use tokio::task;
use tokio_util::io::{StreamReader, SyncIoBridge};

use crate::config::Storage;
use crate::secrets::Secrets;
use crate::sha256_digest::Sha256Digest;
use crate::timestamp::Timestamp;

/// The bytes an upload sends at a time. Parts of a multipart upload must be at least 5 MiB,
/// and a file this size or smaller goes up in one request.
const PART_BYTES: usize = 16 << 20;

/// Where the copy of the database goes, under the prefix.
const DATABASE_OBJECT: &str = "mirrorwatch.db.age";

/// The message the name key is derived from, so object names change only with the archive key.
const NAME_KEY_LABEL: &[u8] = b"mirrorwatch object names v1";

/// The bucket, the archive key, and how fast to upload. Clones share one connection pool.
#[derive(Clone)]
pub struct CloudStore {
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the sync loop, the dashboard and downloads in flight use one client"
        )
    )]
    store: Arc<dyn ObjectStore>,
    prefix: String,
    identity: Identity,
    names: [u8; 32],
    upload_mbps: u32,
    target: CloudTarget,
}

impl Debug for CloudStore {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("CloudStore")
            .field("target", &self.target)
            .field("upload_mbps", &self.upload_mbps)
            .finish_non_exhaustive()
    }
}

/// What the uploaded objects depend on: once a file is uploaded, none of it may change, or the
/// object can't be found or decrypted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudTarget {
    /// The S3 endpoint.
    pub endpoint: String,
    /// The bucket.
    pub bucket: String,
    /// The prefix the objects are under.
    pub prefix: String,
    /// The archive key's id: the start of the SHA-256 of its public half.
    pub key_id: String,
}

impl CloudStore {
    /// The bucket `storage` names, with the credentials and archive key in `secrets`, or `None`
    /// when `storage` names no bucket.
    ///
    /// # Errors
    ///
    /// Fails when a bucket is named but a credential or the archive key is missing or invalid,
    /// or the client can't be built.
    pub fn from_config(storage: &Storage, secrets: &Secrets) -> Result<Option<Self>> {
        let Some(bucket) = &storage.bucket else {
            return Ok(None);
        };
        let (Some(access_key), Some(secret_key)) =
            (&secrets.s3_access_key_id, &secrets.s3_secret_access_key)
        else {
            bail!("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set to use a bucket");
        };
        let identity = archive_identity(secrets)?;
        let store = AmazonS3Builder::new()
            .with_endpoint(&bucket.endpoint)
            .with_bucket_name(&bucket.name)
            .with_region(&bucket.region)
            .with_access_key_id(access_key)
            .with_secret_access_key(secret_key)
            .with_allow_http(bucket.endpoint.starts_with("http://"))
            .with_virtual_hosted_style_request(false)
            .build()
            .context("couldn't set up the S3 client")?;
        Ok(Some(Self::new(
            Arc::new(store),
            &bucket.endpoint,
            &bucket.name,
            &bucket.prefix,
            identity,
            storage.upload_mbps,
        )))
    }

    /// A store over `store`, for the bucket at `endpoint` named `bucket`.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "takes the client the clones share")
    )]
    #[must_use]
    pub fn new(
        store: Arc<dyn ObjectStore>,
        endpoint: &str,
        bucket: &str,
        prefix: &str,
        identity: Identity,
        upload_mbps: u32,
    ) -> Self {
        let names = name_key(&identity);
        let target = CloudTarget {
            endpoint: endpoint.to_owned(),
            bucket: bucket.to_owned(),
            prefix: prefix.to_owned(),
            key_id: key_id(&identity.to_public()),
        };
        Self {
            store,
            prefix: prefix.to_owned(),
            identity,
            names,
            upload_mbps,
            target,
        }
    }

    /// What the uploaded objects depend on.
    #[must_use]
    pub fn target(&self) -> &CloudTarget {
        &self.target
    }

    /// The object path of `name` under the prefix.
    fn path(&self, name: &str) -> Path {
        if self.prefix.is_empty() {
            Path::from(name)
        } else {
            Path::from(format!("{}/{name}", self.prefix))
        }
    }

    /// The object that holds the file with this digest: a keyed hash of the digest, so someone
    /// who can list the bucket can't tell which public files it holds.
    #[must_use]
    pub fn object(&self, digest: Sha256Digest) -> Path {
        let name = keyed_name(&self.names, digest);
        self.path(&format!("blobs/{name}"))
    }

    /// Encrypts the file at `source` and uploads it as `object`, in one request when it fits in
    /// a part and as a multipart upload otherwise, then checks the bucket holds all of it.
    /// Returns the object's size.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be read, the upload fails, or the object's size afterwards
    /// isn't what was sent.
    pub async fn upload(&self, source: &FsPath, object: &Path) -> Result<u64> {
        let writer = BufWriter::with_capacity(Arc::clone(&self.store), object.clone(), PART_BYTES)
            .with_max_concurrency(1);
        let recipient = self.identity.to_public();
        let path = source.to_owned();
        let handle = Handle::current();
        let upload_mbps = self.upload_mbps;
        let sent = task::spawn_blocking(move || {
            encrypt_into(&path, &recipient, writer, &handle, upload_mbps)
        })
        .await?
        .with_context(|| format!("couldn't upload {}", source.display()))?;
        match self.size(object).await? {
            Some(size) if size == sent => Ok(sent),
            Some(size) => bail!("the bucket holds {size} bytes of {object}, not the {sent} sent"),
            None => bail!("the bucket doesn't list {object} after its upload"),
        }
    }

    /// The size of `object`, or `None` when the bucket doesn't hold it.
    ///
    /// # Errors
    ///
    /// Fails when the bucket can't be asked.
    pub async fn size(&self, object: &Path) -> Result<Option<u64>> {
        let head = self.store.head(object).await;
        if let Err(object_store::Error::NotFound { .. }) = head {
            return Ok(None);
        }
        Ok(Some(head?.size))
    }

    /// Deletes `object`.
    ///
    /// # Errors
    ///
    /// Fails when the bucket refuses.
    pub async fn delete(&self, object: &Path) -> Result<()> {
        Ok(self.store.delete(object).await?)
    }

    /// The size of every object under the prefix's `blobs/`, by path.
    ///
    /// # Errors
    ///
    /// Fails when the bucket can't be listed.
    pub async fn sizes(&self) -> Result<HashMap<Path, u64>> {
        use futures::TryStreamExt as _;

        let prefix = self.path("blobs");
        let listed: Vec<_> = self.store.list(Some(&prefix)).try_collect().await?;
        Ok(listed
            .into_iter()
            .map(|meta| (meta.location, meta.size))
            .collect())
    }

    /// A reader of `object`'s plaintext. It blocks, so call it on a blocking thread, with
    /// `handle` naming the runtime the client runs on.
    ///
    /// # Errors
    ///
    /// Fails when the object can't be fetched, or its age header doesn't open with the archive
    /// key.
    pub fn open_blocking(&self, handle: &Handle, object: &Path) -> Result<Box<dyn Read + Send>> {
        use futures::TryStreamExt as _;

        let fetched = handle
            .block_on(self.store.get(object))
            .with_context(|| format!("couldn't fetch {object}"))?;
        let stream = fetched.into_stream().map_err(io::Error::other);
        let raw = SyncIoBridge::new_with_handle(StreamReader::new(stream), handle.clone());
        let decryptor = Decryptor::new_buffered(BufReader::with_capacity(1 << 20, raw))
            .with_context(|| format!("{object} isn't an age file"))?;
        let identity: &dyn age::Identity = &self.identity;
        let reader = decryptor
            .decrypt(iter::once(identity))
            .with_context(|| format!("{object} doesn't open with the archive key"))?;
        Ok(Box::new(reader))
    }

    /// The size of the database copy in the bucket, or `None` when there's none. A bucket that
    /// holds it is the bucket mirrorwatch uploaded to, which a missing object alone doesn't show.
    ///
    /// # Errors
    ///
    /// Fails when the bucket can't be asked.
    pub async fn database_copy_size(&self) -> Result<Option<u64>> {
        self.size(&self.path(DATABASE_OBJECT)).await
    }

    /// Uploads an encrypted copy of the database file at `source`.
    ///
    /// # Errors
    ///
    /// Fails as [`CloudStore::upload`] does.
    pub async fn upload_database(&self, source: &FsPath) -> Result<u64> {
        self.upload(source, &self.path(DATABASE_OBJECT)).await
    }

    /// Uploads a small encrypted object, reads it back, and deletes it, to show the endpoint,
    /// bucket, credentials and archive key all work.
    ///
    /// # Errors
    ///
    /// Fails at whichever step doesn't work, saying which.
    pub async fn probe(&self, scratch: &FsPath) -> Result<()> {
        use std::io::Read as _;

        let body = format!("mirrorwatch probe {}", Timestamp::now().unix());
        fs::write(scratch, &body)?;
        let object = self.path(&format!(
            "probe-{}",
            keyed_name(&self.names, sha256_of(body.as_bytes()))
        ));
        let uploaded = self.upload(scratch, &object).await;
        fs::remove_file(scratch)?;
        uploaded.context("uploading a test object failed")?;
        let store = self.clone();
        let handle = Handle::current();
        let path = object.clone();
        let read = task::spawn_blocking(move || {
            let mut text = String::new();
            store
                .open_blocking(&handle, &path)?
                .read_to_string(&mut text)?;
            anyhow::Ok(text)
        })
        .await?
        .context("reading the test object back failed")?;
        self.delete(&object)
            .await
            .context("deleting the test object failed")?;
        if read != body {
            bail!("the test object came back different from what was sent");
        }
        Ok(())
    }
}

/// The bucket in use, shared by the sync loop, which sets it from the configuration, and the
/// dashboard, which reads files through it. It also holds the lock that deleting a data disk
/// copy and changing the storage settings both take, so a delete always sees the latest
/// settings and a change never misses a delete.
#[derive(Debug, Default)]
pub struct CurrentCloud {
    store: RwLock<Option<CloudStore>>,
    changing: Mutex<()>,
}

impl CurrentCloud {
    /// The bucket in use, if any.
    #[must_use]
    pub fn get(&self) -> Option<CloudStore> {
        self.store.read().map_or(None, |current| current.clone())
    }

    /// Uses `store` from now on.
    pub fn set(&self, store: Option<CloudStore>) {
        if let Ok(mut current) = self.store.write() {
            *current = store;
        }
    }

    /// Waits for, then holds, the lock around a delete of a data disk copy or a change of the
    /// storage settings.
    pub async fn changing(&self) -> MutexGuard<'_, ()> {
        self.changing.lock().await
    }
}

/// A new archive key.
#[derive(Debug)]
pub struct ArchiveKey {
    /// The value for `MIRRORWATCH_ARCHIVE_KEY`, `AGE-SECRET-KEY-PQ-1…`.
    pub secret: String,
    /// Its id, as [`key_id`] gives it.
    pub id: String,
}

/// Makes a new archive key.
#[must_use]
pub fn new_archive_key() -> ArchiveKey {
    let identity = Identity::generate();
    ArchiveKey {
        id: key_id(&identity.to_public()),
        secret: identity.to_string().expose_secret().to_owned(),
    }
}

/// A short id of an archive key that shows which key is in use without revealing it: the
/// first 16 hex digits of the SHA-256 of its public half.
#[must_use]
pub fn key_id(recipient: &Recipient) -> String {
    let digest = sha256_of(recipient.to_string().as_bytes()).to_string();
    digest.get(..16).unwrap_or(&digest).to_owned()
}

/// `error` and its causes as one line, leaving out a cause whose text an earlier part already
/// holds, since `object_store`'s errors repeat their sources' text.
#[must_use]
pub fn describe(error: &anyhow::Error) -> String {
    let mut text = String::new();
    for cause in error.chain() {
        let part = cause.to_string();
        if text.contains(&part) {
            continue;
        }
        if !text.is_empty() {
            text.push_str(": ");
        }
        text.push_str(&part);
    }
    text
}

/// The archive key in `secrets`.
///
/// # Errors
///
/// Fails when it's missing or isn't an age post-quantum secret key.
pub fn archive_identity(secrets: &Secrets) -> Result<Identity> {
    use std::str::FromStr as _;

    let Some(key) = &secrets.archive_key else {
        bail!(
            "MIRRORWATCH_ARCHIVE_KEY must be set to use a bucket; `mirrorwatch archive-key` makes one"
        );
    };
    Identity::from_str(key.trim()).map_err(|_| {
        anyhow::anyhow!(
            "MIRRORWATCH_ARCHIVE_KEY isn't an age post-quantum secret key (AGE-SECRET-KEY-PQ-1…)"
        )
    })
}

/// The key object names are hashed with, derived from the archive key.
fn name_key(identity: &Identity) -> [u8; 32] {
    let secret = identity.to_string();
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret.expose_secret().as_bytes())
        .unwrap_or_else(|_| unreachable!("HMAC takes a key of any length"));
    mac.update(NAME_KEY_LABEL);
    mac.finalize().into_bytes().into()
}

/// The digits of a hex name.
const HEX: &[u8; 16] = b"0123456789abcdef";

/// The hex name of the object for `digest`.
fn keyed_name(key: &[u8; 32], digest: Sha256Digest) -> String {
    let mut mac = <Hmac<Sha256>>::new_from_slice(key)
        .unwrap_or_else(|_| unreachable!("HMAC takes a key of any length"));
    mac.update(digest.to_string().as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .fold(String::with_capacity(64), |mut hex, byte| {
            hex.push(char::from(HEX[usize::from(byte >> 4)]));
            hex.push(char::from(HEX[usize::from(byte & 0xf)]));
            hex
        })
}

fn sha256_of(bytes: &[u8]) -> Sha256Digest {
    use sha2::Digest as _;

    Sha256Digest::from_bytes(Sha256::digest(bytes).into())
}

/// Encrypts the file at `path` to `recipient` into `writer`, at most `upload_mbps` when it's
/// set, and finishes the upload. Returns the bytes sent. A failed upload is aborted, so the
/// bucket keeps no part of it. It blocks, so call it on a blocking thread.
fn encrypt_into(
    path: &FsPath,
    recipient: &Recipient,
    writer: BufWriter,
    handle: &Handle,
    upload_mbps: u32,
) -> Result<u64> {
    let mut bridge = SyncIoBridge::new_with_handle(writer, handle.clone());
    let written = encrypt_to(path, recipient, &mut bridge, upload_mbps)
        .and_then(|sent| Ok(bridge.shutdown().map(|()| sent)?));
    if written.is_err()
        && let Err(abort) = handle.block_on(bridge.into_inner().abort())
    {
        tracing::warn!(error = %abort, "couldn't abort a failed upload");
    }
    written
}

fn encrypt_to(
    path: &FsPath,
    recipient: &Recipient,
    output: &mut impl Write,
    upload_mbps: u32,
) -> Result<u64> {
    let recipient: &dyn age::Recipient = recipient;
    let encryptor = Encryptor::with_recipients(iter::once(recipient))?;
    let paced = Paced {
        inner: output,
        sent: 0,
        started: Instant::now(),
        upload_mbps,
    };
    let mut writer = encryptor.wrap_output(paced)?;
    io::copy(
        &mut BufReader::with_capacity(1 << 20, File::open(path)?),
        &mut writer,
    )?;
    Ok(writer.finish()?.sent)
}

/// Counts what passes through to `inner`, and waits as needed to keep it within
/// `upload_mbps`, when that's set.
struct Paced<W> {
    inner: W,
    sent: u64,
    started: Instant,
    upload_mbps: u32,
}

impl<W: Write> Write for Paced<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(data)?;
        self.sent = self
            .sent
            .saturating_add(u64::try_from(written).unwrap_or(u64::MAX));
        if self.upload_mbps > 0 {
            #[expect(
                clippy::cast_precision_loss,
                reason = "a pace needs no precision past 2^52 bytes"
            )]
            let seconds = self.sent as f64 * 8.0 / (f64::from(self.upload_mbps) * 1_000_000.0);
            if let Some(wait) = Duration::from_secs_f64(seconds).checked_sub(self.started.elapsed())
            {
                thread::sleep(wait);
            }
        }
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use object_store::memory::InMemory;

    use std::future::Future;

    use tokio::runtime::Builder;

    use super::*;

    /// Runs `future` on a runtime with worker threads, which the blocking reads from the bucket
    /// need beside it.
    fn block_on<F: Future>(future: F) -> F::Output {
        Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(future)
    }

    fn store(identity: Identity) -> CloudStore {
        CloudStore::new(
            Arc::new(InMemory::new()),
            "http://127.0.0.1:9",
            "bucket",
            "mirrorwatch",
            identity,
            0,
        )
    }

    async fn round_trip(store: &CloudStore, content: &[u8]) -> Vec<u8> {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("file");
        fs::write(&source, content).unwrap();
        let object = store.object(sha256_of(content));
        let size = store.upload(&source, &object).await.unwrap();
        assert!(
            size > u64::try_from(content.len()).unwrap(),
            "the object holds the age header and tags besides the content"
        );
        let reader = store.clone();
        let handle = Handle::current();
        task::spawn_blocking(move || {
            let mut back = Vec::new();
            reader
                .open_blocking(&handle, &object)
                .unwrap()
                .read_to_end(&mut back)
                .unwrap();
            back
        })
        .await
        .unwrap()
    }

    #[test]
    fn a_file_comes_back_as_it_went_up() {
        block_on(async {
            let store = store(Identity::generate());
            for content in [Vec::new(), b"hello".to_vec()] {
                assert_eq!(
                    round_trip(&store, &content).await,
                    content,
                    "{} bytes",
                    content.len()
                );
            }
        });
    }

    #[test]
    fn a_file_larger_than_a_part_goes_up_in_parts() {
        block_on(async {
            let store = store(Identity::generate());
            let content: Vec<u8> = (0..PART_BYTES * 2 + 12_345)
                .map(|index| u8::try_from(index % 251).unwrap())
                .collect();
            assert!(
                round_trip(&store, &content).await == content,
                "the content after three parts"
            );
        });
    }

    #[test]
    fn the_bucket_holds_only_ciphertext_under_hashed_names() {
        block_on(async {
            let identity = Identity::generate();
            let store = store(identity.clone());
            let content = b"a public release file, easy to recognize".repeat(100);
            round_trip(&store, &content).await;
            let digest = sha256_of(&content);
            let object = store.object(digest);
            assert!(
                !object.as_ref().contains(&digest.to_string()),
                "the name must not hold the digest: {object}"
            );
            let stored = store
                .store
                .get(&object)
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap();
            assert!(
                !stored
                    .windows(20)
                    .any(|window| content.windows(20).any(|part| part == window)),
                "the object must not hold the content in the clear"
            );
            assert_eq!(
                store.object(digest),
                CloudStore::new(
                    Arc::new(InMemory::new()),
                    "e",
                    "b",
                    "mirrorwatch",
                    identity,
                    0
                )
                .object(digest),
                "the same key names the same object"
            );
            assert_ne!(
                store.object(digest),
                self::store(Identity::generate()).object(digest),
                "another key names another object"
            );
        });
    }

    #[test]
    fn another_key_cant_read_an_object() {
        block_on(async {
            let store = store(Identity::generate());
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("file");
            fs::write(&source, b"secret").unwrap();
            let object = store.object(sha256_of(b"secret"));
            store.upload(&source, &object).await.unwrap();
            let mut other = store.clone();
            other.identity = Identity::generate();
            let handle = Handle::current();
            let opened =
                task::spawn_blocking(move || other.open_blocking(&handle, &object).is_ok())
                    .await
                    .unwrap();
            assert!(!opened, "another key must not open the object");
        });
    }

    #[test]
    fn a_description_leaves_out_repeated_causes() {
        let error = anyhow::Error::from(io::Error::other("no such bucket"))
            .context("Error performing PUT: no such bucket")
            .context("couldn't upload a file");
        assert_eq!(
            describe(&error),
            "couldn't upload a file: Error performing PUT: no such bucket",
            "each text once"
        );
    }

    #[test]
    fn a_new_archive_key_parses_back() {
        let ArchiveKey { secret, id } = new_archive_key();
        let secrets = Secrets {
            archive_key: Some(secret),
            ..Secrets::default()
        };
        let identity = archive_identity(&secrets).unwrap();
        assert_eq!(key_id(&identity.to_public()), id, "the id matches");
        assert_eq!(id.len(), 16, "16 hex digits");
        let wrong = Secrets {
            archive_key: Some("not a key".to_owned()),
            ..Secrets::default()
        };
        assert!(archive_identity(&wrong).is_err(), "a bad key fails");
        assert!(
            archive_identity(&Secrets::default()).is_err(),
            "a missing key fails"
        );
    }
}
