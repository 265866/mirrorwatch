//! Moves stored files between the data disk and the bucket until each has the copies
//! `[storage]` asks for: uploads in `both` and `cloud`, deletes the data disk's copy in `cloud`
//! once the bucket's is confirmed, and copies files back in `both` and `local`. It also checks
//! the bucket's copies and keeps an encrypted copy of the database there.

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::time::{Duration, Instant};

use age::DecryptError;
use anyhow::{Result, bail};
use futures::future::{self, Either};
use sha2::Sha256;
use tokio::runtime::Handle;
use tokio::sync::Notify;
use tokio::{task, time};

use crate::alert_card::AlertCard;
use crate::blob_store::{self, BlobStore, StoredFile};
use crate::cloud_store::{self, CloudStore, CloudTarget, CurrentCloud};
use crate::config::{Config, Storage, StorageMode};
use crate::database::{BlobCopies, BlobRecord, Database};
use crate::secrets::Secrets;
use crate::sha256_digest::Sha256Digest;
use crate::timestamp::Timestamp;
use crate::{disk_space, download};

/// The flag that records what uploaded objects depend on, as JSON, so a change that would
/// orphan them is refused.
pub const CLOUD_TARGET_FLAG: &str = "cloud_target";

/// The flag that holds the last sync problem, until a sync works.
pub const CLOUD_PROBLEM_FLAG: &str = "cloud_problem";

/// The flag that holds when the bucket was last listed and the database copied.
pub const CLOUD_DAILY_FLAG: &str = "cloud_daily_at";

/// The flag that holds whether failing syncs alerted.
const CLOUD_ALERTED_FLAG: &str = "cloud_alerted";

/// How long one round works before it reads the configuration again, so a change of mode
/// takes effect within it.
const ROUND_BUDGET: Duration = Duration::from_mins(10);

/// How long the loop waits between rounds with nothing to do, unless woken.
const IDLE_WAIT: Duration = Duration::from_mins(10);

/// How long the loop waits after a failed round.
const RETRY_WAIT: Duration = Duration::from_mins(5);

/// Failed rounds in a row before they alert.
const FAILURES_BEFORE_ALERT: u32 = 3;

/// How often the bucket is listed and the database copied.
const DAILY: Duration = Duration::from_hours(24);

/// How often one uploaded file is downloaded and checked in full.
const VERIFY_EVERY: Duration = Duration::from_hours(1);

/// Missing objects the daily listing may find before it needs more than half of them missing
/// to stop, rather than forget them, as a sign it's listing the wrong place.
const SUSPICIOUS_MISSING: usize = 10;

/// Bytes in a decimal gigabyte, the unit of `reserve_gb`.
const GIGABYTE: u64 = 1_000_000_000;

/// What a round left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Round {
    /// Every file has the copies the mode asks for.
    Done,
    /// The round ran out of time with files left.
    More,
}

/// How many stored files have which copies.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct CopyCounts {
    /// Files only the data disk holds.
    pub local_only: u64,
    /// Files both hold.
    pub both: u64,
    /// Files only the bucket holds.
    pub cloud_only: u64,
    /// Files neither holds.
    pub missing: u64,
    /// Bytes of the data disk's copies, as stored.
    pub local_bytes: u64,
    /// Bytes of the bucket's objects.
    pub cloud_bytes: u64,
}

/// Counts which copies each of `copies` has. It looks at the data disk, so call it on a
/// blocking thread.
#[must_use]
pub fn count_copies(blobs: &BlobStore, copies: &[BlobCopies]) -> CopyCounts {
    let mut counts = CopyCounts::default();
    for copy in copies {
        let local = blobs.find(copy.record.sha256).is_some();
        match (local, copy.uploaded_size) {
            (true, None) => counts.local_only += 1,
            (true, Some(_)) => counts.both += 1,
            (false, Some(_)) => counts.cloud_only += 1,
            (false, None) => counts.missing += 1,
        }
        if local {
            counts.local_bytes = counts.local_bytes.saturating_add(copy.record.stored_size);
        }
        counts.cloud_bytes = counts
            .cloud_bytes
            .saturating_add(copy.uploaded_size.unwrap_or(0));
    }
    counts
}

/// The sync's state between rounds.
#[derive(Debug)]
pub struct CloudSync<'service> {
    secrets: &'service Secrets,
    database: &'service Database,
    current: &'service CurrentCloud,
    /// `mirrorwatch.toml`, read again under the lock before each delete of a data disk copy.
    config_path: &'service Path,
    /// The storage settings the bucket in `current` was built from.
    configured: Option<Storage>,
    failures: u32,
    last_verify: Option<Instant>,
}

impl<'service> CloudSync<'service> {
    /// A sync that sets `current` to the bucket `config_path` names.
    #[must_use]
    pub fn new(
        secrets: &'service Secrets,
        database: &'service Database,
        current: &'service CurrentCloud,
        config_path: &'service Path,
    ) -> Self {
        Self {
            secrets,
            database,
            current,
            config_path,
            configured: None,
            failures: 0,
            last_verify: None,
        }
    }

    /// Runs rounds forever, reading the configuration before each and falling back to `config`
    /// when it's broken, which the pass loop alerts on. `wake` starts a round at once, as after
    /// the dashboard changes the storage settings. It first empties the scratch directory,
    /// which only a stopped copy leaves files in.
    ///
    /// # Errors
    ///
    /// Fails when the scratch directory can't be emptied, or when the database fails while
    /// recording how a round went.
    pub async fn run(&mut self, mut config: Config, wake: &Notify) -> Result<()> {
        let scratch = scratch_dir(&config.data_dir);
        if scratch.exists() {
            fs::remove_dir_all(&scratch)?;
        }
        loop {
            if let Ok(fresh) = Config::load(self.config_path)
                && fresh.data_dir == config.data_dir
            {
                config = fresh;
            }
            let wait = match self.round(&config).await {
                Ok(round) => {
                    self.succeeded().await?;
                    match round {
                        Round::More => continue,
                        Round::Done => IDLE_WAIT,
                    }
                }
                Err(error) => {
                    self.failed(&cloud_store::describe(&error)).await?;
                    RETRY_WAIT
                }
            };
            let woken = pin!(wake.notified());
            let slept = pin!(time::sleep(wait));
            if let Either::Left(_) = future::select(woken, slept).await {
                tracing::debug!("woken to sync the bucket");
            }
        }
    }

    async fn succeeded(&mut self) -> Result<()> {
        self.failures = 0;
        self.database.set_flag(CLOUD_PROBLEM_FLAG, None).await?;
        if self.database.flag(CLOUD_ALERTED_FLAG).await?.is_some() {
            self.database
                .alert_and_set_flag(
                    &AlertCard::storage_recovered(),
                    CLOUD_ALERTED_FLAG,
                    None,
                    Timestamp::now(),
                )
                .await?;
        }
        Ok(())
    }

    async fn failed(&mut self, problem: &str) -> Result<()> {
        tracing::warn!(error = %problem, "syncing the bucket failed");
        self.failures = self.failures.saturating_add(1);
        self.database
            .set_flag(CLOUD_PROBLEM_FLAG, Some(problem))
            .await?;
        if self.failures >= FAILURES_BEFORE_ALERT
            && self.database.flag(CLOUD_ALERTED_FLAG).await?.is_none()
        {
            let now = Timestamp::now();
            self.database
                .alert_and_set_flag(
                    &AlertCard::storage_failing(problem, self.failures),
                    CLOUD_ALERTED_FLAG,
                    Some(&now.rfc3339()),
                    now,
                )
                .await?;
        }
        Ok(())
    }

    /// Builds the bucket's client when the storage settings changed, and shares it.
    fn configure(&mut self, storage: &Storage) -> Result<Option<CloudStore>> {
        if self.configured.as_ref() != Some(storage) {
            self.current.set(None);
            self.configured = None;
            let store = CloudStore::from_config(storage, self.secrets)?;
            self.current.set(store);
            self.configured = Some(storage.clone());
        }
        Ok(self.current.get())
    }

    /// One round: brings files toward the copies the mode asks for, for up to
    /// [`ROUND_BUDGET`], then the daily and hourly checks once nothing is left.
    async fn round(&mut self, config: &Config) -> Result<Round> {
        let Some(store) = self.configure(&config.storage)? else {
            self.forget_cleared_bucket(&config.data_dir).await?;
            return Ok(Round::Done);
        };
        check_target(self.database, store.target()).await?;
        let blobs = BlobStore::new(&config.data_dir, config.zstd_level);
        let scratch = scratch_dir(&config.data_dir);
        fs::create_dir_all(&scratch)?;
        let mode = config.storage.mode;
        let deadline = Instant::now() + ROUND_BUDGET;
        let mut problems = Problems::default();
        for copy in self.database.blob_copies().await? {
            if Instant::now() >= deadline {
                problems.into_result()?;
                return Ok(Round::More);
            }
            let digest = copy.record.sha256;
            let result = match (blobs.find(digest), copy.uploaded_size) {
                (Some(local), None) if mode.uploads() => {
                    self.upload(&store, &blobs, &local, copy.record, mode).await
                }
                (Some(local), Some(uploaded)) if mode == StorageMode::Cloud => {
                    self.drop_local(&store, &blobs, &local, copy.record, uploaded)
                        .await
                }
                (None, Some(_)) if mode != StorageMode::Cloud => {
                    self.restore(&store, &blobs, &scratch, &copy, config).await
                }
                _ => Ok(()),
            };
            problems.note(digest, result);
        }
        problems.into_result()?;
        self.daily(&store, &blobs, &scratch).await?;
        self.verify_one(&store, &blobs).await?;
        Ok(Round::Done)
    }

    /// With no bucket set but files recorded as uploaded, as after the bucket settings were
    /// removed from `mirrorwatch.toml`: forgets those uploads when the data disk holds every
    /// file, and fails otherwise, since the files only the bucket holds can't be read.
    async fn forget_cleared_bucket(&self, data_dir: &Path) -> Result<()> {
        if self.database.uploaded_count().await? == 0 {
            return Ok(());
        }
        let _changing = self.current.changing().await;
        let copies = self.database.blob_copies().await?;
        let blobs = BlobStore::new(data_dir, 1);
        let counts = task::spawn_blocking(move || count_copies(&blobs, &copies)).await?;
        if counts.cloud_only > 0 {
            bail!(
                "{} stored files are only in the bucket, but `[storage]` names no bucket; set the \
                 bucket back to read them",
                counts.cloud_only
            );
        }
        self.database.forget_uploads().await?;
        self.database.set_flag(CLOUD_TARGET_FLAG, None).await
    }

    /// Uploads the data disk's copy, records it, and in `cloud` mode deletes the data disk's
    /// copy, since [`CloudStore::upload`] confirmed the bucket holds all of it.
    async fn upload(
        &self,
        store: &CloudStore,
        blobs: &BlobStore,
        local: &StoredFile,
        record: BlobRecord,
        mode: StorageMode,
    ) -> Result<()> {
        let digest = record.sha256;
        if local.compressed != record.compressed {
            bail!(
                "the data disk holds {digest} {}, but its record says {}; not uploading it",
                encoding(local.compressed),
                encoding(record.compressed)
            );
        }
        record_target(self.database, store.target()).await?;
        let uploaded = store.upload(&local.path, &store.object(digest)).await?;
        self.database
            .mark_uploaded(digest, uploaded, Timestamp::now())
            .await?;
        tracing::info!(sha256 = %digest, bytes = uploaded, "uploaded a stored file");
        if mode == StorageMode::Cloud {
            self.release_local(blobs, local, record).await?;
        }
        Ok(())
    }

    /// Deletes the data disk's copy once the bucket's object is there at its recorded size;
    /// when it isn't, forgets the upload, so the next round uploads the file again.
    async fn drop_local(
        &self,
        store: &CloudStore,
        blobs: &BlobStore,
        local: &StoredFile,
        record: BlobRecord,
        uploaded: u64,
    ) -> Result<()> {
        let digest = record.sha256;
        match store.size(&store.object(digest)).await? {
            Some(size) if size == uploaded => self.release_local(blobs, local, record).await,
            found => {
                self.database.mark_not_uploaded(digest).await?;
                bail!(
                    "the bucket's copy of {digest} is {}, not {uploaded} bytes; uploading it again",
                    found.map_or_else(|| "missing".to_owned(), |size| format!("{size} bytes"))
                )
            }
        }
    }

    /// Deletes the data disk's copy of a file the bucket holds, once the copy reads back as the
    /// recorded content, and only while `mirrorwatch.toml` still asks for `cloud` with the
    /// same bucket. It reads the file under the lock a change of settings takes, so a change
    /// the dashboard just saved is always seen.
    async fn release_local(
        &self,
        blobs: &BlobStore,
        local: &StoredFile,
        record: BlobRecord,
    ) -> Result<()> {
        let source = StoredFile {
            path: local.path.clone(),
            compressed: record.compressed,
            cloud: None,
        };
        let content = task::spawn_blocking(move || digest_of(&source)).await??;
        if content.sha256 != record.sha256 || content.size != record.size {
            bail!(
                "the data disk's copy of {} reads back as {} bytes with SHA-256 {}; keeping it",
                record.sha256,
                content.size,
                content.sha256
            );
        }
        let _changing = self.current.changing().await;
        let still_cloud = Config::load(self.config_path).is_ok_and(|config| {
            config.storage.mode == StorageMode::Cloud
                && self.configured.as_ref() == Some(&config.storage)
        });
        if still_cloud {
            remove_local(blobs, record.sha256).await?;
        }
        Ok(())
    }

    /// Copies a file the data disk lacks back from the bucket, checks its digest, and moves
    /// it into place.
    async fn restore(
        &self,
        store: &CloudStore,
        blobs: &BlobStore,
        scratch: &Path,
        copy: &BlobCopies,
        config: &Config,
    ) -> Result<()> {
        let record = copy.record;
        let free = disk_space::free_bytes(&config.data_dir)?;
        let reserve = config.reserve_gb.saturating_mul(GIGABYTE);
        if free.saturating_sub(reserve) < record.stored_size {
            bail!(
                "copying {} back needs {}, and only {} is free beside the {} reserve",
                record.sha256,
                disk_space::gigabytes(record.stored_size),
                disk_space::gigabytes(free.saturating_sub(reserve)),
                disk_space::gigabytes(reserve)
            );
        }
        let partial = download::temporary_path(scratch, "restore");
        let source = StoredFile {
            path: partial.clone(),
            compressed: record.compressed,
            cloud: None,
        };
        let store = store.clone();
        let handle = Handle::current();
        let object = store.object(record.sha256);
        let target = partial.clone();
        let fetched = task::spawn_blocking(move || -> Result<Content> {
            let mut reader = store.open_blocking(&handle, &object)?;
            let mut file = File::create(&target)?;
            io::copy(&mut reader, &mut file)?;
            file.sync_all()?;
            digest_of(&source)
        })
        .await?;
        let checked = fetched.and_then(
            |Content {
                 sha256: digest,
                 size,
             }| {
                if digest != record.sha256 || size != record.size {
                    bail!(
                        "the bucket's copy of {} holds {size} bytes with SHA-256 {digest}",
                        record.sha256
                    );
                }
                blobs.place(&partial, record.sha256, record.compressed)
            },
        );
        if checked.is_err() && partial.exists() {
            fs::remove_file(&partial)?;
        }
        checked?;
        tracing::info!(sha256 = %record.sha256, "copied a stored file back from the bucket");
        Ok(())
    }

    /// Once a day: uploads a copy of the database, then lists the bucket to check every
    /// uploaded file's object is there at its recorded size.
    async fn daily(&self, store: &CloudStore, blobs: &BlobStore, scratch: &Path) -> Result<()> {
        let now = Timestamp::now();
        if let Some(last) = self.database.flag(CLOUD_DAILY_FLAG).await?
            && let Ok(last) = Timestamp::parse_rfc3339(&last)
            && now.unix().saturating_sub(last.unix()) < i64::try_from(DAILY.as_secs())?
        {
            return Ok(());
        }
        if self.database.uploaded_count().await? > 0 {
            let copy = download::temporary_path(scratch, "db");
            let uploaded = match self.database.copy_to(&copy).await {
                Ok(()) => store.upload_database(&copy).await,
                Err(error) => Err(error),
            };
            if copy.exists() {
                fs::remove_file(&copy)?;
            }
            uploaded?;
        }
        let sizes = store.sizes().await?;
        let copies = self.database.blob_copies().await?;
        let mut uploaded_total = 0_usize;
        let mut missing = Vec::new();
        for copy in &copies {
            let Some(uploaded) = copy.uploaded_size else {
                continue;
            };
            uploaded_total += 1;
            match sizes.get(&store.object(copy.record.sha256)) {
                Some(&size) if size == uploaded => {}
                found => missing.push((
                    copy.record.sha256,
                    found.map_or_else(
                        || "the bucket doesn't list it".to_owned(),
                        |size| format!("the bucket lists {size} bytes, not {uploaded}"),
                    ),
                )),
            }
        }
        if missing.len() > SUSPICIOUS_MISSING && missing.len() * 2 > uploaded_total {
            bail!(
                "the bucket lists only {} of the {uploaded_total} uploaded files right; forgetting \
                 none of them until that's looked at",
                uploaded_total - missing.len()
            );
        }
        for (digest, problem) in missing {
            self.lose_copy(store, blobs, digest, &problem).await?;
        }
        self.database
            .set_flag(CLOUD_DAILY_FLAG, Some(&now.rfc3339()))
            .await
    }

    /// At most once every [`VERIFY_EVERY`], downloads the uploaded file checked longest ago,
    /// decrypts it, and checks its digest.
    async fn verify_one(&mut self, store: &CloudStore, blobs: &BlobStore) -> Result<()> {
        if self
            .last_verify
            .is_some_and(|last| last.elapsed() < VERIFY_EVERY)
        {
            return Ok(());
        }
        let copies = self.database.blob_copies().await?;
        let Some(copy) = copies
            .iter()
            .filter(|copy| copy.uploaded_size.is_some())
            .min_by(|left, right| left.verified_at.cmp(&right.verified_at))
        else {
            return Ok(());
        };
        self.last_verify = Some(Instant::now());
        let record = copy.record;
        let store_for_loss = store.clone();
        let store = store.clone();
        let handle = Handle::current();
        let object = store.object(record.sha256);
        let checked = task::spawn_blocking(move || -> Result<Content> {
            digest_of_reader(store.open_blocking(&handle, &object)?, record.compressed)
        })
        .await?;
        match checked {
            Ok(Content { sha256, size }) if sha256 == record.sha256 && size == record.size => {
                self.database
                    .mark_verified(record.sha256, Timestamp::now())
                    .await
            }
            Ok(Content { sha256, size }) => {
                let problem = format!("it decrypts to {size} bytes with SHA-256 {sha256}");
                self.lose_copy(&store_for_loss, blobs, record.sha256, &problem)
                    .await
            }
            Err(error) if damaged(&error) => {
                let problem = cloud_store::describe(&error);
                self.lose_copy(&store_for_loss, blobs, record.sha256, &problem)
                    .await
            }
            Err(error) => Err(error),
        }
    }

    /// Forgets the bucket's copy of a file that turned out missing or damaged, so the data
    /// disk's copy, if any, is uploaded again. With no such copy, it forgets only once the
    /// bucket shows it's the right one by holding the database copy, since a missing object
    /// alone can mean a wrong or unreachable bucket, and alerts that the file is lost; the
    /// forgetting lets the next full release scan download it again.
    async fn lose_copy(
        &self,
        store: &CloudStore,
        blobs: &BlobStore,
        digest: Sha256Digest,
        problem: &str,
    ) -> Result<()> {
        let local = blobs.find(digest).is_some();
        if !local && store.database_copy_size().await?.is_none() {
            bail!(
                "the bucket's copy of {digest} looks unusable ({problem}), but the bucket doesn't \
                 hold mirrorwatch's database copy either, so it may be the wrong bucket; \
                 forgetting nothing"
            );
        }
        tracing::warn!(sha256 = %digest, %problem, "the bucket's copy of a stored file is unusable");
        self.database.mark_not_uploaded(digest).await?;
        if !local {
            self.database
                .queue_alert(
                    None,
                    &AlertCard::cloud_copy_lost(&digest.to_string(), problem),
                    Timestamp::now(),
                )
                .await?;
        }
        Ok(())
    }
}

/// Where the sync writes files it's copying back and the database copy: beside `blobs/`, so a
/// finished file moves in by rename, and apart from `tmp/`, which each pass empties.
#[must_use]
pub fn scratch_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cloud-tmp")
}

/// Fails when the bucket settings or the archive key differ from those files were uploaded
/// with, since those objects could no longer be found or read. With no file uploaded, any
/// settings are fine.
///
/// # Errors
///
/// Fails on that, or on a database error.
pub async fn check_target(database: &Database, target: &CloudTarget) -> Result<()> {
    let Some(recorded) = database.flag(CLOUD_TARGET_FLAG).await? else {
        return Ok(());
    };
    let recorded: CloudTarget = serde_json::from_str(&recorded)?;
    if recorded == *target {
        return Ok(());
    }
    if database.uploaded_count().await? == 0 {
        database.set_flag(CLOUD_TARGET_FLAG, None).await?;
        return Ok(());
    }
    bail!(
        "files were uploaded to bucket {} at {} under prefix {:?} with archive key {}; set \
         `[storage]` and MIRRORWATCH_ARCHIVE_KEY back to those, since the uploaded files can't \
         be found or read otherwise",
        recorded.bucket,
        recorded.endpoint,
        recorded.prefix,
        recorded.key_id
    )
}

async fn record_target(database: &Database, target: &CloudTarget) -> Result<()> {
    if database.flag(CLOUD_TARGET_FLAG).await?.is_none() {
        database
            .set_flag(CLOUD_TARGET_FLAG, Some(&serde_json::to_string(target)?))
            .await?;
    }
    Ok(())
}

fn encoding(compressed: bool) -> &'static str {
    if compressed {
        "zstd-compressed"
    } else {
        "uncompressed"
    }
}

async fn remove_local(blobs: &BlobStore, digest: Sha256Digest) -> Result<()> {
    let blobs = blobs.clone();
    if task::spawn_blocking(move || blobs.remove_local(digest)).await?? {
        tracing::info!(sha256 = %digest, "deleted the data disk's copy; the bucket holds it");
    }
    Ok(())
}

/// A stored file's content, as read back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Content {
    sha256: Sha256Digest,
    size: u64,
}

/// Whether reading an object failed because the object is missing or damaged, rather than
/// because the bucket couldn't be reached: the bucket doesn't have it, its age header doesn't
/// open with the archive key, or its content fails age's authentication.
fn damaged(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.downcast_ref::<DecryptError>().is_some()
            || matches!(
                cause.downcast_ref::<object_store::Error>(),
                Some(object_store::Error::NotFound { .. })
            )
            || cause
                .downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::InvalidData)
    })
}

/// The SHA-256 and size of a stored file's content, decompressed.
fn digest_of(stored: &StoredFile) -> Result<Content> {
    digest_of_reader(blob_store::open_as_stored(stored)?, stored.compressed)
}

fn digest_of_reader(raw: Box<dyn Read + Send>, compressed: bool) -> Result<Content> {
    use sha2::Digest as _;

    let mut content = blob_store::decode(raw, compressed)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1 << 20];
    let mut size = 0_u64;
    loop {
        let read = content.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(buffer.get(..read).unwrap_or_default());
        size = size.saturating_add(u64::try_from(read)?);
    }
    Ok(Content {
        sha256: Sha256Digest::from_bytes(hasher.finalize().into()),
        size,
    })
}

/// The files a round couldn't bring to their copies. One failure doesn't stop the others.
#[derive(Debug, Default)]
struct Problems {
    count: usize,
    first: Option<String>,
}

impl Problems {
    fn note(&mut self, digest: Sha256Digest, result: Result<()>) {
        if let Err(error) = result {
            let error = cloud_store::describe(&error);
            tracing::warn!(sha256 = %digest, %error, "couldn't sync a stored file");
            self.count += 1;
            if self.first.is_none() {
                self.first = Some(format!("{digest}: {error}"));
            }
        }
    }

    fn into_result(self) -> Result<()> {
        match self.first {
            None => Ok(()),
            Some(first) => bail!(
                "{} stored files couldn't be synced; the first: {first}",
                self.count
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use age::pq::Identity;
    use object_store::memory::InMemory;
    use object_store::path::Path as ObjectPath;
    use object_store::{ObjectStore, ObjectStoreExt as _, PutPayload};
    use tempfile::TempDir;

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
    use crate::database::BlobRecord;

    /// The `compressed` argument for a file stored as downloaded.
    const UNCOMPRESSED: bool = false;

    struct Fixture {
        dir: TempDir,
        database: Database,
        current: CurrentCloud,
        secrets: Secrets,
        #[cfg_attr(
            dylint_lib = "trellis_lints",
            expect(
                shared_ownership,
                reason = "each store the test builds shares one bucket"
            )
        )]
        memory: Arc<InMemory>,
        identity: Identity,
    }

    impl Fixture {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let database = Database::open(&dir.path().join("mirrorwatch.db"))
                .await
                .unwrap();
            Self {
                dir,
                database,
                current: CurrentCloud::default(),
                secrets: Secrets::default(),
                memory: Arc::new(InMemory::new()),
                identity: Identity::generate(),
            }
        }

        fn config_text(&self, mode: &str) -> String {
            format!(
                "data_dir = \"{}\"\nreserve_gb = 0\n[storage]\nmode = \"{mode}\"\n\
                 endpoint = \"http://127.0.0.1:9\"\nbucket = \"test-bucket\"\nregion = \"r1\"",
                self.dir.path().display()
            )
        }

        fn config(&self, mode: &str) -> Config {
            Config::parse(&self.config_text(mode)).unwrap()
        }

        fn store(&self, identity: Identity) -> CloudStore {
            let memory: Arc<dyn ObjectStore> = self.memory.clone();
            CloudStore::new(
                memory,
                "http://127.0.0.1:9",
                "test-bucket",
                "mirrorwatch",
                identity,
                0,
            )
        }

        fn blobs(&self) -> BlobStore {
            BlobStore::new(self.dir.path(), 3)
        }

        /// Stores `content` uncompressed, as a download would, and records it.
        async fn keep(&self, content: &[u8]) -> Sha256Digest {
            use sha2::Digest as _;

            let digest = Sha256Digest::from_bytes(Sha256::digest(content).into());
            let path = self.blobs().path(digest, UNCOMPRESSED);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content).unwrap();
            let size = u64::try_from(content.len()).unwrap();
            self.database
                .record_blob(
                    BlobRecord {
                        sha256: digest,
                        size,
                        stored_size: size,
                        compressed: false,
                    },
                    Timestamp::now(),
                )
                .await
                .unwrap();
            digest
        }

        fn config_path(&self) -> PathBuf {
            self.dir.path().join("mirrorwatch.toml")
        }

        /// A round in `mode` with the in-memory bucket and `identity`, with `mirrorwatch.toml`
        /// saying `mode` too.
        async fn round(&self, mode: &str, identity: &Identity) -> Result<Round> {
            self.round_with_file(mode, mode, identity).await
        }

        /// One file check of [`CloudSync::verify_one`], in `cloud` mode.
        async fn verify(&self, store: &CloudStore) -> Result<()> {
            let config = self.config("cloud");
            fs::write(self.config_path(), self.config_text("cloud")).unwrap();
            let path = self.config_path();
            let mut sync = CloudSync::new(&self.secrets, &self.database, &self.current, &path);
            sync.configured = Some(config.storage.clone());
            sync.verify_one(store, &self.blobs()).await
        }

        /// A round in `mode` while `mirrorwatch.toml` already says `file_mode`, as when the
        /// dashboard saves a change during a round.
        async fn round_with_file(
            &self,
            mode: &str,
            file_mode: &str,
            identity: &Identity,
        ) -> Result<Round> {
            let config = self.config(mode);
            fs::write(self.config_path(), self.config_text(file_mode)).unwrap();
            let path = self.config_path();
            let mut sync = CloudSync::new(&self.secrets, &self.database, &self.current, &path);
            self.current.set(Some(self.store(identity.clone())));
            sync.configured = Some(config.storage.clone());
            sync.round(&config).await
        }

        async fn uploaded(&self, digest: Sha256Digest) -> Option<u64> {
            self.database
                .blob(digest)
                .await
                .unwrap()
                .unwrap()
                .uploaded_size
        }

        async fn read_back(&self, digest: Sha256Digest) -> Vec<u8> {
            let stored = self
                .blobs()
                .locate(digest, UNCOMPRESSED, self.current.get().as_ref())
                .unwrap();
            task::spawn_blocking(move || {
                let mut content = Vec::new();
                blob_store::read_stored(&stored, &mut content).unwrap();
                content
            })
            .await
            .unwrap()
        }
    }

    #[test]
    fn both_uploads_and_keeps_the_local_copy() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file one").await;
            let round = fixture.round("both", &fixture.identity).await.unwrap();
            assert_eq!(round, Round::Done, "one small file fits in a round");
            assert!(
                fixture.uploaded(digest).await.is_some(),
                "the upload is recorded"
            );
            assert!(
                fixture.blobs().find(digest).is_some(),
                "the data disk keeps its copy"
            );
            assert!(
                fixture
                    .database
                    .flag(CLOUD_TARGET_FLAG)
                    .await
                    .unwrap()
                    .is_some(),
                "the bucket and key are pinned once a file is uploaded"
            );
            assert!(
                fixture
                    .memory
                    .head(&ObjectPath::from("mirrorwatch/mirrorwatch.db.age"))
                    .await
                    .is_ok(),
                "the database is copied to the bucket"
            );
        });
    }

    #[test]
    fn cloud_moves_files_off_the_disk_and_reads_them_from_the_bucket() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file two").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            assert!(fixture.uploaded(digest).await.is_some(), "uploaded");
            assert!(
                fixture.blobs().find(digest).is_none(),
                "the data disk's copy is gone"
            );
            assert_eq!(
                fixture.read_back(digest).await,
                b"release file two",
                "a read comes from the bucket"
            );
        });
    }

    #[test]
    fn local_copies_files_back_from_the_bucket() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file three").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            assert!(
                fixture.blobs().find(digest).is_none(),
                "moved to the bucket"
            );
            fixture.round("local", &fixture.identity).await.unwrap();
            let local = fixture.blobs().find(digest).expect("copied back");
            assert_eq!(
                fs::read(local.path).unwrap(),
                b"release file three",
                "the copy is the file"
            );
            assert!(
                fixture.uploaded(digest).await.is_some(),
                "the bucket's copy stays recorded"
            );
        });
    }

    #[test]
    fn another_archive_key_is_refused_once_files_are_uploaded() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file four").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            let error = fixture
                .round("local", &Identity::generate())
                .await
                .unwrap_err();
            assert!(
                format!("{error:#}").contains("set `[storage]` and MIRRORWATCH_ARCHIVE_KEY back"),
                "the error says what to do: {error:#}"
            );
            assert!(
                fixture.blobs().find(digest).is_none(),
                "nothing was copied back with the wrong key"
            );
        });
    }

    #[test]
    fn a_missing_object_is_uploaded_again_from_the_disk() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file five").await;
            fixture.round("both", &fixture.identity).await.unwrap();
            let store = fixture.store(fixture.identity.clone());
            fixture.memory.delete(&store.object(digest)).await.unwrap();
            fixture
                .database
                .set_flag(CLOUD_DAILY_FLAG, None)
                .await
                .unwrap();
            fixture.round("both", &fixture.identity).await.unwrap();
            assert!(
                fixture.uploaded(digest).await.is_none(),
                "the daily listing forgets the missing copy"
            );
            fixture.round("both", &fixture.identity).await.unwrap();
            assert!(
                fixture.memory.head(&store.object(digest)).await.is_ok(),
                "the next round uploads it again"
            );
            assert!(fixture.uploaded(digest).await.is_some(), "and records it");
        });
    }

    #[test]
    fn a_damaged_only_copy_alerts() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file six").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            let store = fixture.store(fixture.identity.clone());
            fixture
                .memory
                .put(&store.object(digest), PutPayload::from_static(b"not age"))
                .await
                .unwrap();
            fixture.verify(&store).await.unwrap();
            assert!(
                fixture.uploaded(digest).await.is_none(),
                "the damaged copy is forgotten"
            );
            let alerts = fixture.database.pending_alerts().await.unwrap();
            assert!(
                alerts
                    .iter()
                    .any(|alert| alert.card.title == "A stored file's only copy is damaged"),
                "an alert says the only copy is damaged: {alerts:?}"
            );
        });
    }

    #[test]
    fn a_round_keeps_local_copies_once_the_file_leaves_cloud() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file seven").await;
            fixture
                .round_with_file("cloud", "both", &fixture.identity)
                .await
                .unwrap();
            assert!(fixture.uploaded(digest).await.is_some(), "uploaded");
            assert!(
                fixture.blobs().find(digest).is_some(),
                "a round that began in cloud keeps the copy once the file says both"
            );
        });
    }

    #[test]
    fn a_file_whose_encoding_disagrees_with_its_record_stays_put() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file eight").await;
            let raw = fixture.blobs().path(digest, UNCOMPRESSED);
            let mut zst = raw.clone().into_os_string();
            zst.push(".zst");
            fs::rename(&raw, &zst).unwrap();
            let error = fixture.round("cloud", &fixture.identity).await.unwrap_err();
            assert!(
                format!("{error:#}").contains("not uploading it"),
                "the upload is refused: {error:#}"
            );
            assert!(fixture.uploaded(digest).await.is_none(), "nothing recorded");
            assert!(
                fixture.blobs().find(digest).is_some(),
                "the data disk keeps its copy"
            );
        });
    }

    #[test]
    fn a_missing_only_copy_in_what_may_be_the_wrong_bucket_is_kept() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file nine").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            let store = fixture.store(fixture.identity.clone());
            fixture.memory.delete(&store.object(digest)).await.unwrap();
            fixture
                .memory
                .delete(&ObjectPath::from("mirrorwatch/mirrorwatch.db.age"))
                .await
                .unwrap();
            let error = fixture.verify(&store).await.unwrap_err();
            assert!(
                format!("{error:#}").contains("forgetting nothing"),
                "says why nothing was forgotten: {error:#}"
            );
            assert!(
                fixture.uploaded(digest).await.is_some(),
                "the record of the only copy stays"
            );
        });
    }

    #[test]
    fn removing_the_bucket_from_the_file_forgets_uploads_only_when_all_are_local() {
        block_on(async {
            let fixture = Fixture::new().await;
            let digest = fixture.keep(b"release file ten").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            let no_bucket = format!("data_dir = \"{}\"\n", fixture.dir.path().display());
            let config = Config::parse(&no_bucket).unwrap();
            fs::write(fixture.config_path(), &no_bucket).unwrap();
            let path = fixture.config_path();
            let mut sync =
                CloudSync::new(&fixture.secrets, &fixture.database, &fixture.current, &path);
            let error = sync.round(&config).await.unwrap_err();
            assert!(
                format!("{error:#}").contains("only in the bucket"),
                "a file only the bucket holds fails the round: {error:#}"
            );
            fixture.round("local", &fixture.identity).await.unwrap();
            assert!(fixture.blobs().find(digest).is_some(), "copied back");
            let mut sync =
                CloudSync::new(&fixture.secrets, &fixture.database, &fixture.current, &path);
            sync.round(&config).await.unwrap();
            assert!(
                fixture.uploaded(digest).await.is_none(),
                "with every file local, the uploads are forgotten"
            );
            assert!(
                fixture
                    .database
                    .flag(CLOUD_TARGET_FLAG)
                    .await
                    .unwrap()
                    .is_none(),
                "and the bucket is no longer pinned"
            );
        });
    }

    #[test]
    fn copies_are_counted_by_where_they_are() {
        block_on(async {
            let fixture = Fixture::new().await;
            let kept = fixture.keep(b"stays local").await;
            let moved = fixture.keep(b"goes to the bucket").await;
            fixture.round("cloud", &fixture.identity).await.unwrap();
            fixture.database.mark_not_uploaded(kept).await.unwrap();
            fs::create_dir_all(fixture.blobs().path(kept, UNCOMPRESSED).parent().unwrap()).unwrap();
            fs::write(fixture.blobs().path(kept, UNCOMPRESSED), b"stays local").unwrap();
            let copies = fixture.database.blob_copies().await.unwrap();
            let counts = count_copies(&fixture.blobs(), &copies);
            assert_eq!(counts.local_only, 1, "one only on the disk: {counts:?}");
            assert_eq!(counts.cloud_only, 1, "one only in the bucket: {counts:?}");
            assert!(
                fixture.blobs().find(moved).is_none(),
                "the moved file left the disk"
            );
        });
    }
}
