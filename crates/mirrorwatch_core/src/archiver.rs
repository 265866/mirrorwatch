//! One pass over the watchlist: check each item, keep what changed, and alert on what matters.

use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, bail};
use futures::stream;
use reqwest::Client;
use tokio::sync::Mutex;
use tokio::{task, time};

use crate::alert_card::{AlertCard, DROPPED_LIMIT, ForcedMove};
use crate::availability::{self, Availability, Change, Observation};
use crate::blob_store::BlobStore;
use crate::check_requests::{CheckRequests, RequestedCheck};
use crate::config::{Config, Entry};
use crate::database::{BlobRecord, Database, ItemState, RefChange, ReleaseRecord};
use crate::discord_webhook::{CardRefused, Delivery, DiscordWebhook};
use crate::disk_space;
use crate::download::{self, GitBlobId};
use crate::git_mirror::{GitMirror, LfsRefs};
use crate::github_client::{Asset, GitHubClient, ReleasesPage, RepoStatus};
use crate::hugging_face_client::{HuggingFaceClient, ModelFile, ModelStatus};
use crate::repo_name::RepoName;
use crate::secrets::Secrets;
use crate::sha256_digest::Sha256Digest;
use crate::timestamp::Timestamp;
use crate::watched_item::WatchedItem;

/// Failed checks in a row before an item alerts.
const FAILURES_BEFORE_ALERT: u32 = 3;

/// How often the releases are read in full, ignoring the `ETag`, which only covers the first
/// page, so a file added to an older release is found within a day.
const FULL_RELEASE_SCAN: Duration = Duration::from_hours(24);

/// The flag that holds the bytes under `blobs/` and `git/`, measured each pass.
pub const DATA_BYTES_FLAG: &str = "data_bytes";

/// The flag that holds whether low disk space has alerted.
const LOW_DISK_FLAG: &str = "low_disk_alerted";

/// Bytes in a decimal gigabyte, the unit of the disk settings.
const GIGABYTE: u64 = 1_000_000_000;

/// Everything one pass needs.
#[derive(Debug)]
pub struct Archiver {
    config: Config,
    database: Database,
    blobs: BlobStore,
    git: GitMirror,
    github: GitHubClient,
    huggingface: HuggingFaceClient,
    discord: Option<DiscordWebhook>,
    /// Held while alerts are sent, so two checks that end together don't send one twice.
    delivering: Mutex<()>,
    /// The room downloads in progress hold on the disk.
    space: SpaceHeld,
}

/// The bytes that downloads in progress may still need, which no other download may count as
/// free.
#[derive(Debug, Default)]
struct SpaceHeld(AtomicU64);

impl SpaceHeld {
    /// Holds `needed` bytes until the reservation drops, unless that would leave less than
    /// `reserve` of `free`, beside the room already held. A download's own bytes count twice
    /// while it writes, once in `free` and once in its reservation, which errs toward refusing.
    fn hold(&self, free: u64, reserve: u64, needed: u64) -> Result<Reservation<'_>> {
        let mut held = self.0.load(Ordering::Acquire);
        loop {
            if free.saturating_sub(held) < needed.saturating_add(reserve) {
                bail!(
                    "{} more would leave less than the {} reserve; {} is free, {} of it held \
                     for downloads in progress",
                    disk_space::gigabytes(needed),
                    disk_space::gigabytes(reserve),
                    disk_space::gigabytes(free),
                    disk_space::gigabytes(held)
                );
            }
            match self.0.compare_exchange_weak(
                held,
                held + needed,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Ok(Reservation {
                        held: &self.0,
                        bytes: needed,
                    });
                }
                Err(now) => held = now,
            }
        }
    }
}

/// Room on the disk held for one download until it's dropped.
#[derive(Debug)]
struct Reservation<'space> {
    held: &'space AtomicU64,
    bytes: u64,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.held.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

/// How a pass went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PassSummary {
    /// Items checked.
    pub items: usize,
    /// Items whose check failed.
    pub failures: usize,
}

/// Why an item is checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Asked {
    /// A pass reached it.
    BySchedule,
    /// Someone asked for this item, and waits for the check to end.
    ByRequest,
}

/// What a check of an item found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Checked {
    /// Up, and everything that changed is kept.
    Kept,
    /// Taken down or gone: there was nothing to keep.
    Down,
}

/// The files of one release scan or model revision that couldn't be kept. One failure doesn't
/// stop the others; the check fails once all were tried.
#[derive(Debug, Default)]
struct Failures {
    count: usize,
    first: Option<String>,
}

impl Failures {
    fn note(&mut self, name: &str, result: Result<()>) {
        if let Err(error) = result {
            tracing::warn!(file = %name, error = format!("{error:#}"), "couldn't keep a file");
            self.count += 1;
            if self.first.is_none() {
                self.first = Some(format!("{name}: {error:#}"));
            }
        }
    }

    fn into_result(self, what: &str) -> Result<()> {
        match self.first {
            None => Ok(()),
            Some(first) => bail!("{} {what} couldn't be kept; the first: {first}", self.count),
        }
    }
}

impl Archiver {
    /// An archiver for `config`, writing to `database`.
    ///
    /// # Errors
    ///
    /// Fails when the HTTP client can't be built.
    pub fn try_new(config: Config, secrets: &Secrets, database: Database) -> Result<Self> {
        let http = Client::builder()
            .user_agent(concat!("mirrorwatch/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(300))
            .build()?;
        Ok(Self {
            blobs: BlobStore::new(&config.data_dir, config.zstd_level),
            git: GitMirror::new(
                &config.data_dir,
                &config.endpoints.github_git,
                secrets.github_token.clone(),
            ),
            github: GitHubClient::new(
                http.clone(),
                &config.endpoints.github_api,
                secrets.github_token.clone(),
            ),
            huggingface: HuggingFaceClient::new(
                http.clone(),
                &config.endpoints.huggingface,
                secrets.huggingface_token.clone(),
            ),
            discord: secrets.discord_webhook_url.clone().map(|url| {
                DiscordWebhook::new(http, url).with_dashboard(config.dashboard_url.clone())
            }),
            config,
            database,
            delivering: Mutex::new(()),
            space: SpaceHeld::default(),
        })
    }

    /// Checks every item on the watchlist once, `parallel_checks` at a time in the watchlist's
    /// order, and sends the alerts each check queued as it ends. A failed item doesn't stop the
    /// pass. Each item's waiting request in `checks` is taken as the pass reaches it, and answered
    /// with how its check ended.
    ///
    /// # Errors
    ///
    /// Fails only when the database or the temporary directory fails, not when an item does.
    pub async fn run_pass(&self, checks: &CheckRequests) -> Result<PassSummary> {
        use futures::stream::StreamExt as _;

        let pass = self.database.start_pass(Timestamp::now()).await?;
        self.blobs.clear_temporary()?;
        let entries = self.config.entries();
        self.database
            .sync_watchlist(&entries, Timestamp::now())
            .await?;
        if let Err(error) = self.check_disk().await {
            tracing::warn!(
                error = format!("{error:#}"),
                "couldn't check the free disk space"
            );
        }
        if let Err(error) = self.mark_forced().await {
            tracing::warn!(
                error = format!("{error:#}"),
                "couldn't mark earlier force-pushes"
            );
        }
        let mut checked = stream::iter(&entries)
            .map(|entry| self.check_in_pass(entry, checks))
            .buffer_unordered(self.config.parallel_checks);
        let mut failures = 0;
        while let Some(worked) = checked.next().await {
            if !worked? {
                failures += 1;
            }
        }
        drop(checked);
        self.deliver_alerts().await?;
        self.database
            .finish_pass(pass, entries.len(), failures, Timestamp::now())
            .await?;
        Ok(PassSummary {
            items: entries.len(),
            failures,
        })
    }

    /// Checks the watchlist's items in `requested`, taken from `checks`, as a pass would, alerts
    /// and failure counts included, but without recording a pass, so the overview's last pass
    /// stays the last full one. A key no longer on the watchlist is skipped. Returns how many were
    /// checked.
    ///
    /// # Errors
    ///
    /// Fails only when the database fails, not when an item does.
    pub async fn check_now(
        &self,
        requested: &BTreeMap<String, i64>,
        checks: &CheckRequests,
    ) -> Result<usize> {
        let entries = self.config.entries();
        self.database
            .sync_watchlist(&entries, Timestamp::now())
            .await?;
        let mut checked = 0;
        for entry in &entries {
            if let Some(&request) = requested.get(&entry.item.key()) {
                self.check_requested(entry, request, checks).await?;
                self.deliver_alerts().await?;
                checked += 1;
            }
        }
        Ok(checked)
    }

    /// Checks one item for a pass, answering its waiting request, and sends the alerts that
    /// queued. Returns whether the check worked.
    async fn check_in_pass(&self, entry: &Entry, checks: &CheckRequests) -> Result<bool> {
        let worked = match checks.take(&entry.item.key()).await {
            Some(request) => self.check_requested(entry, request, checks).await?,
            None => self.check_entry(entry, Asked::BySchedule).await?,
        };
        self.deliver_alerts().await?;
        Ok(worked)
    }

    /// Checks one item that someone asked for, and tells `checks` how it ended once the database
    /// has it. Returns whether the check worked.
    async fn check_requested(
        &self,
        entry: &Entry,
        request: i64,
        checks: &CheckRequests,
    ) -> Result<bool> {
        let key = entry.item.key();
        let before = self.database.item_state(&key).await?;
        let kept_before = self.database.kept(&key).await?;
        let worked = self.check_entry(entry, Asked::ByRequest).await?;
        let after = self.database.item_state(&key).await?;
        let was_down = matches!(
            before.availability,
            Availability::TakenDown | Availability::Gone
        );
        let outcome = RequestedCheck {
            request,
            availability: after.availability.as_str(),
            consecutive_failures: after.consecutive_failures,
            recovered: worked
                && after.availability == Availability::Available
                && (was_down || before.consecutive_failures > 0),
            copied: self.database.kept(&key).await? != kept_before,
        };
        checks.answer(&key, outcome).await;
        Ok(worked)
    }

    /// When a check that just ended did so. Whoever asked for it knows it's done by
    /// `last_checked_at` moving, and times are kept to the second, so a requested check that ended
    /// in the same second as the one before it waits for the next.
    async fn end_of_check(&self, key: &str, asked: Asked) -> Result<Timestamp> {
        let now = Timestamp::now();
        if asked == Asked::BySchedule {
            return Ok(now);
        }
        let last = self.database.last_checked_at(key).await?;
        if last.is_some_and(|last| last.unix() == now.unix()) {
            time::sleep(now.until_next_second()).await;
            return Ok(Timestamp::now());
        }
        Ok(now)
    }

    /// Checks one item and records how it went. Returns whether the check worked.
    async fn check_entry(&self, entry: &Entry, asked: Asked) -> Result<bool> {
        let key = entry.item.key();
        let state = self.database.item_state(&key).await?;
        let result = match &entry.item {
            WatchedItem::GitHub(repo) => {
                self.check_github(&entry.item, repo, entry.releases, &state)
                    .await
            }
            WatchedItem::HuggingFace(model) => self.check_model(&entry.item, model, &state).await,
        };
        if let WatchedItem::GitHub(repo) = &entry.item {
            self.measure_mirror(&key, repo).await?;
        }
        let now = self.end_of_check(&key, asked).await?;
        match result {
            Ok(Checked::Kept) => {
                let recovered = AlertCard::kept_again(&entry.item);
                self.database.record_success(&key, &recovered, now).await?;
                Ok(true)
            }
            Ok(Checked::Down) => {
                self.database.record_down(&key, now).await?;
                Ok(true)
            }
            Err(error) => {
                let error = format!("{error:#}");
                tracing::warn!(item = %key, %error, "the check failed");
                let run = self.database.record_failure(&key, &error, now).await?;
                if run.count >= FAILURES_BEFORE_ALERT {
                    let card = AlertCard::failing(&entry.item, run.count, &error, run.since);
                    self.database.alert_failures_once(&key, &card, now).await?;
                }
                Ok(false)
            }
        }
    }

    /// Records what a check found about availability, with an alert when it changed, and says
    /// whether to go on and keep what changed.
    async fn observe(
        &self,
        item: &WatchedItem,
        state: &ItemState,
        observation: &Observation,
    ) -> Result<Checked> {
        let key = item.key();
        let alert = match availability::change(state.availability, observation.availability) {
            None => None,
            Some(Change::Back) => Some(AlertCard::available_again(item)),
            Some(down) => {
                let kept = self.database.kept(&key).await?;
                let last = state
                    .last_success_at
                    .as_deref()
                    .map(Timestamp::parse_rfc3339)
                    .transpose()?;
                Some(if down == Change::Gone {
                    AlertCard::gone(item, kept, last)
                } else {
                    AlertCard::taken_down(item, observation.detail.as_deref(), kept, last)
                })
            }
        };
        self.database
            .observe(&key, observation, alert.as_ref(), Timestamp::now())
            .await?;
        Ok(if observation.availability == Availability::Available {
            Checked::Kept
        } else {
            Checked::Down
        })
    }

    async fn check_github(
        &self,
        item: &WatchedItem,
        repo: &RepoName,
        releases: bool,
        state: &ItemState,
    ) -> Result<Checked> {
        let key = &item.key();
        let observation = match self.github.repo_status(repo).await? {
            RepoStatus::Available { full_name } => {
                if !full_name.eq_ignore_ascii_case(&repo.to_string()) {
                    tracing::info!(item = %key, now = %full_name, "the repository was renamed");
                }
                Observation {
                    availability: Availability::Available,
                    detail: None,
                }
            }
            RepoStatus::Blocked { reason, notice_url } => {
                let reason = reason.map(|reason| format!("Reason: {reason}."));
                let notice = notice_url.map(|url| format!("Notice: {url}"));
                let detail = [reason, notice]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" ");
                Observation {
                    availability: Availability::TakenDown,
                    detail: (!detail.is_empty()).then_some(detail),
                }
            }
            RepoStatus::NotFound => Observation {
                availability: Availability::Gone,
                detail: None,
            },
        };
        if self.observe(item, state, &observation).await? == Checked::Down {
            return Ok(Checked::Down);
        }
        drop(self.reserve_space(0)?);
        let known = self.database.current_refs(key).await?;
        let sync = self.git.sync(repo, &known, Timestamp::now()).await?;
        self.database
            .set_default_branch(key, sync.default_branch.as_deref())
            .await?;
        let owed_before = state.lfs_pending;
        let mut lfs_owed = owed_before;
        if let Some(snapshot) = &sync.snapshot {
            let newly_owed = sync.uses_lfs && !owed_before;
            let alert = self
                .force_push_alert(key, repo, &known, &sync.changes)
                .await?;
            self.database
                .record_ref_changes(
                    key,
                    snapshot,
                    &sync.changes,
                    newly_owed,
                    alert.as_ref(),
                    Timestamp::now(),
                )
                .await?;
            tracing::info!(item = %key, %snapshot, refs = sync.changes.len(), "kept a snapshot");
            lfs_owed |= newly_owed;
        }
        let lfs = if lfs_owed {
            drop(self.reserve_space(0)?);
            let refs = match &sync.snapshot {
                Some(snapshot) if !owed_before => LfsRefs::Snapshot {
                    name: snapshot,
                    changes: &sync.changes,
                },
                _ => LfsRefs::All,
            };
            let fetched = self.git.fetch_lfs(repo, refs).await;
            if fetched.is_ok() {
                self.database.clear_lfs_owed(key).await?;
            }
            fetched
        } else {
            Ok(())
        };
        let release_result = if releases {
            self.sync_releases(key, repo, state).await
        } else {
            Ok(())
        };
        lfs.map_err(|error| error.context("Git LFS files weren't all fetched"))?;
        release_result?;
        Ok(Checked::Kept)
    }

    async fn sync_releases(&self, key: &str, repo: &RepoName, state: &ItemState) -> Result<()> {
        let now = Timestamp::now();
        let full_scan = state.releases_scanned_at.is_none_or(|scanned| {
            now.unix().saturating_sub(scanned.unix())
                >= i64::try_from(FULL_RELEASE_SCAN.as_secs()).unwrap_or(i64::MAX)
        });
        let mut etag = if full_scan {
            None
        } else {
            state.releases_etag.as_deref()
        };
        let mut url = self.github.releases_url(repo);
        let mut first_etag = None;
        let mut first = true;
        let mut failed = Failures::default();
        loop {
            let (releases, next, page_etag) = match self.github.releases_page(&url, etag).await? {
                ReleasesPage::NotModified => return Ok(()),
                ReleasesPage::Page {
                    releases,
                    next,
                    etag,
                } => (releases, next, etag),
            };
            if first {
                first_etag = page_etag;
                first = false;
            }
            etag = None;
            for release in &releases {
                let record = ReleaseRecord {
                    id: release.id,
                    tag_name: &release.tag_name,
                    name: release.name.as_deref(),
                    body: release.body.as_deref(),
                    draft: release.draft,
                    prerelease: release.prerelease,
                    published_at: release.published_at.as_deref(),
                };
                self.database.record_release(key, &record, now).await?;
                for asset in &release.assets {
                    failed.note(&asset.name, self.keep_asset(key, release.id, asset).await);
                }
            }
            match next {
                Some(next) => url = next,
                None => break,
            }
        }
        failed.into_result("release files")?;
        self.database
            .set_releases_scanned(key, first_etag.as_deref(), full_scan.then_some(now))
            .await
    }

    async fn keep_asset(&self, key: &str, release_id: u64, asset: &Asset) -> Result<()> {
        if asset.state != "uploaded" {
            return Ok(());
        }
        if let Some(digest) = self.database.asset_sha256(key, asset.id).await?
            && self.is_kept(digest).await?
        {
            return Ok(());
        }
        let expected = match &asset.digest {
            Some(digest) => Sha256Digest::from_github(digest)?,
            None => None,
        };
        let stored = match expected {
            Some(digest) => self.stored(digest, asset.size).await?,
            None => None,
        };
        let blob = if let Some(blob) = stored {
            blob
        } else {
            let room = self.reserve_space(asset.size)?;
            let response = self.github.download_asset(asset).await?;
            let download = download::download(
                response,
                self.blobs.temporary_dir(),
                Some(asset.size),
                GitBlobId::Skip,
            )
            .await?;
            if let Some(expected) = expected
                && expected != download.sha256
            {
                bail!(
                    "{} has SHA-256 {}, not the {expected} GitHub lists",
                    asset.name,
                    download.sha256
                );
            }
            let blob = self.blobs.insert(download).await?;
            drop(room);
            blob
        };
        let now = Timestamp::now();
        self.database.record_blob(blob, now).await?;
        self.database
            .record_asset(key, release_id, asset.id, &asset.name, blob, now)
            .await?;
        tracing::info!(item = %key, asset = %asset.name, "kept a release file");
        Ok(())
    }

    async fn check_model(
        &self,
        item: &WatchedItem,
        model: &RepoName,
        state: &ItemState,
    ) -> Result<Checked> {
        let key = &item.key();
        let (observation, info) = match self.huggingface.model_status(model).await? {
            ModelStatus::Available(info) => (
                Observation {
                    availability: Availability::Available,
                    detail: None,
                },
                Some(info),
            ),
            ModelStatus::Disabled => (
                Observation {
                    availability: Availability::TakenDown,
                    detail: Some("Hugging Face disabled the model.".to_owned()),
                },
                None,
            ),
            ModelStatus::NotFound => (
                Observation {
                    availability: Availability::Gone,
                    detail: None,
                },
                None,
            ),
        };
        let checked = self.observe(item, state, &observation).await?;
        let Some(info) = info else {
            return Ok(checked);
        };
        if state.model_revision.as_deref() == Some(info.sha.as_str()) {
            return Ok(Checked::Kept);
        }
        self.database
            .record_model_revision(key, &info.sha, Timestamp::now())
            .await?;
        let mut failed = Failures::default();
        for file in &info.siblings {
            let recorded = self
                .database
                .model_file_sha256(key, &info.sha, &file.path)
                .await?;
            let kept = match recorded {
                Some(digest) => self.is_kept(digest).await?,
                None => false,
            };
            if !kept {
                let kept = self.keep_model_file(key, model, &info.sha, file).await;
                failed.note(&file.path, kept);
            }
        }
        failed.into_result("model files")?;
        self.database
            .complete_model_revision(key, &info.sha, Timestamp::now())
            .await?;
        tracing::info!(item = %key, revision = %info.sha, "kept a model revision");
        Ok(Checked::Kept)
    }

    async fn keep_model_file(
        &self,
        key: &str,
        model: &RepoName,
        revision: &str,
        file: &ModelFile,
    ) -> Result<()> {
        let expected = file
            .lfs
            .as_ref()
            .map(|lfs| Sha256Digest::from_hex(&lfs.sha256))
            .transpose()?;
        let size = file.lfs.as_ref().map(|lfs| lfs.size).or(file.size);
        let stored = match expected.zip(size) {
            Some((digest, size)) => self.stored(digest, size).await?,
            None => None,
        };
        let blob = if let Some(blob) = stored {
            blob
        } else {
            let room = self.reserve_space(size.unwrap_or(0))?;
            let response = self
                .huggingface
                .download(model, revision, &file.path)
                .await?;
            let git_blob_id = if expected.is_some() {
                GitBlobId::Skip
            } else {
                GitBlobId::Compute
            };
            let download =
                download::download(response, self.blobs.temporary_dir(), size, git_blob_id).await?;
            if let Some(expected) = expected
                && expected != download.sha256
            {
                bail!(
                    "{} has SHA-256 {}, not the {expected} the Hub lists",
                    file.path,
                    download.sha256
                );
            }
            if expected.is_none()
                && let (Some(listed), Some(computed)) = (&file.blob_id, &download.git_blob_sha1)
                && listed != computed
            {
                bail!(
                    "{} has git blob id {computed}, not the {listed} the Hub lists",
                    file.path
                );
            }
            let blob = self.blobs.insert(download).await?;
            drop(room);
            blob
        };
        self.database.record_blob(blob, Timestamp::now()).await?;
        self.database
            .record_model_file(key, revision, &file.path, blob)
            .await
    }

    /// Whether the file with this digest is kept, on the data disk or in the bucket.
    async fn is_kept(&self, digest: Sha256Digest) -> Result<bool> {
        if self.blobs.find(digest).is_some() {
            return Ok(true);
        }
        let copies = self.database.blob(digest).await?;
        Ok(copies.is_some_and(|copies| copies.uploaded_size.is_some()))
    }

    /// The record of a file already stored, on the data disk or in the bucket, so it isn't
    /// downloaded again.
    async fn stored(&self, digest: Sha256Digest, size: u64) -> Result<Option<BlobRecord>> {
        let local = self.blobs.find(digest);
        if let Some(copies) = self.database.blob(digest).await?
            && (local.is_some() || copies.uploaded_size.is_some())
        {
            return Ok(Some(copies.record));
        }
        let Some(local) = local else {
            return Ok(None);
        };
        let Ok(metadata) = fs::metadata(&local.path) else {
            return Ok(None);
        };
        Ok(Some(BlobRecord {
            sha256: digest,
            size,
            stored_size: metadata.len(),
            compressed: local.compressed,
        }))
    }

    /// Holds room for a download of `bytes` until the reservation drops, and fails unless the
    /// download leaves the reserve free beside the room other downloads in progress hold. A
    /// download can need twice its size while it's compressed, so it counts twice. A git fetch,
    /// whose size isn't known ahead, passes `0`, and only needs the reserve itself to be free.
    fn reserve_space(&self, bytes: u64) -> Result<Reservation<'_>> {
        let free = disk_space::free_bytes(&self.config.data_dir)?;
        let reserve = self.config.reserve_gb.saturating_mul(GIGABYTE);
        self.space.hold(free, reserve, bytes.saturating_mul(2))
    }

    /// The alert for the refs a sync found forced, or `None` when it found none. Only a ref that
    /// moved counts: a new or deleted ref is never forced, and a move git couldn't judge stays
    /// unknown and never alerts, even once a later pass fills it in.
    async fn force_push_alert(
        &self,
        key: &str,
        repo: &RepoName,
        known: &BTreeMap<String, String>,
        changes: &[RefChange],
    ) -> Result<Option<AlertCard>> {
        let mut moves = Vec::new();
        for change in changes {
            let (Some(true), Some(oid), Some(previous)) =
                (change.forced, &change.oid, known.get(&change.name))
            else {
                continue;
            };
            let dropped = match self
                .git
                .dropped_commits(repo, previous, oid, DROPPED_LIMIT + 1)
                .await
            {
                Ok(count) => Some(count),
                Err(error) => {
                    tracing::warn!(
                        %repo,
                        error = format!("{error:#}"),
                        "couldn't count the commits a force-push dropped"
                    );
                    None
                }
            };
            moves.push(ForcedMove {
                ref_name: change.name.clone(),
                from: previous.clone(),
                to: oid.clone(),
                dropped,
                kept_in: self.database.latest_snapshot(key, &change.name).await?,
            });
        }
        Ok((!moves.is_empty()).then(|| AlertCard::force_pushed(repo, &moves)))
    }

    /// Fills in `forced` for every recorded move of a ref that doesn't have it yet: those kept
    /// before mirrorwatch recorded it, and those git couldn't judge at the time. Items that are
    /// down or no longer watched are included, since their history still shows. A move git
    /// still can't judge stays unknown, with a warning, and is tried again next pass.
    async fn mark_forced(&self) -> Result<()> {
        for change in self.database.unmarked_moves().await? {
            let repo = RepoName::try_new(&change.repo)?;
            if let Some(forced) = self
                .git
                .forced(&repo, &change.oid, &change.previous_oid)
                .await
            {
                self.database.set_forced(&change, forced).await?;
            }
        }
        Ok(())
    }

    /// Records the bytes `repo`'s mirror takes, when there is one, whatever its check found.
    async fn measure_mirror(&self, key: &str, repo: &RepoName) -> Result<()> {
        let path = self.git.repo_path(repo);
        if !path.is_dir() {
            return Ok(());
        }
        let bytes = task::spawn_blocking(move || disk_space::directory_bytes(&path)).await?;
        self.database.set_git_bytes(key, bytes).await
    }

    /// Records the bytes the data takes, and alerts once when free space falls below
    /// `min_free_gb`, and once when it recovers.
    async fn check_disk(&self) -> Result<()> {
        let data_dir = self.config.data_dir.clone();
        let data_bytes = task::spawn_blocking(move || {
            disk_space::directory_bytes(&data_dir.join("blobs"))
                .saturating_add(disk_space::directory_bytes(&data_dir.join("git")))
        })
        .await?;
        self.database
            .set_flag(DATA_BYTES_FLAG, Some(&data_bytes.to_string()))
            .await?;
        let free = disk_space::free_bytes(&self.config.data_dir)?;
        let low = free < self.config.min_free_gb.saturating_mul(GIGABYTE);
        let alerted = self.database.flag(LOW_DISK_FLAG).await?.is_some();
        let now = Timestamp::now();
        if low && !alerted {
            let card = AlertCard::low_disk(free, self.config.min_free_gb);
            self.database
                .alert_and_set_flag(&card, LOW_DISK_FLAG, Some(&now.rfc3339()), now)
                .await?;
        } else if !low && alerted {
            let card = AlertCard::disk_recovered(free);
            self.database
                .alert_and_set_flag(&card, LOW_DISK_FLAG, None, now)
                .await?;
        }
        Ok(())
    }

    /// Sends the queued alerts, oldest first. Without a webhook they go to the log. An alert whose
    /// card Discord refuses stays queued while the rest go on; any other failure leaves the rest
    /// for the next try.
    ///
    /// # Errors
    ///
    /// Fails only on a database error.
    pub async fn deliver_alerts(&self) -> Result<()> {
        let _delivering = self.delivering.lock().await;
        for alert in self.database.pending_alerts().await? {
            tracing::warn!(alert = %alert.message, "alert");
            let delivery = Delivery {
                card: &alert.card,
                item_key: alert.item_key.as_deref(),
                created_at: alert.created_at,
            };
            if let Some(discord) = &self.discord
                && let Err(error) = discord.send(delivery).await
            {
                tracing::warn!(
                    error = format!("{error:#}"),
                    "couldn't send an alert to Discord"
                );
                if error.is::<CardRefused>() {
                    continue;
                }
                return Ok(());
            }
            self.database
                .mark_delivered(alert.id, Timestamp::now())
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_held_for_one_download_is_not_free_for_another_until_it_ends() {
        let space = SpaceHeld::default();
        let first = space
            .hold(100, 10, 50)
            .expect("50 of 100 leaves the reserve");
        assert!(
            space.hold(100, 10, 50).is_err(),
            "50 more would leave nothing beside the first"
        );
        let small = space
            .hold(100, 10, 40)
            .expect("40 more leaves exactly the reserve");
        drop(first);
        drop(small);
        assert!(
            space.hold(100, 10, 90).is_ok(),
            "every reservation released its room"
        );
        assert!(
            space.hold(100, 10, 91).is_err(),
            "but the reserve still counts"
        );
    }
}
