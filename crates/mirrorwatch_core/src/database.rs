//! `mirrorwatch.db`: what mirrorwatch knows about each item, every version it kept, and every
//! alert. A dashboard can read it while the service runs.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use anyhow::{Result, bail};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow};
use sqlx::{AssertSqlSafe, Row, Sqlite, SqliteConnection, SqlitePool, Transaction};

use crate::alert_card::{AlertCard, Kept};
use crate::availability::{Availability, Observation};
use crate::config::{Entry, MAX_PARALLEL_CHECKS};
use crate::sha256_digest::Sha256Digest;
use crate::timestamp::Timestamp;

/// The schema, one script per version. `PRAGMA user_version` records how many have run, so a
/// newer release adds a script and an older database catches up.
const MIGRATIONS: &[&str] = &[
    r"
CREATE TABLE items (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('github', 'huggingface')),
    name TEXT NOT NULL,
    watched INTEGER NOT NULL DEFAULT 1,
    note TEXT,
    added_at TEXT NOT NULL,
    availability TEXT NOT NULL DEFAULT 'unknown',
    availability_detail TEXT,
    availability_changed_at TEXT,
    last_checked_at TEXT,
    last_success_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    failure_alerted INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    releases_etag TEXT,
    releases_scanned_at TEXT,
    model_revision TEXT,
    lfs_pending INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE git_ref_changes (
    item_key TEXT NOT NULL REFERENCES items (key),
    snapshot TEXT NOT NULL,
    ref_name TEXT NOT NULL,
    oid TEXT,
    PRIMARY KEY (item_key, snapshot, ref_name)
);
CREATE TABLE blobs (
    sha256 TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    stored_size INTEGER NOT NULL,
    encoding TEXT NOT NULL CHECK (encoding IN ('raw', 'zstd')),
    stored_at TEXT NOT NULL
);
CREATE TABLE releases (
    item_key TEXT NOT NULL REFERENCES items (key),
    release_id INTEGER NOT NULL,
    tag_name TEXT NOT NULL,
    name TEXT,
    body TEXT,
    draft INTEGER NOT NULL,
    prerelease INTEGER NOT NULL,
    published_at TEXT,
    first_seen_at TEXT NOT NULL,
    PRIMARY KEY (item_key, release_id)
);
CREATE TABLE release_assets (
    item_key TEXT NOT NULL REFERENCES items (key),
    asset_id INTEGER NOT NULL,
    release_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs (sha256),
    stored_at TEXT NOT NULL,
    PRIMARY KEY (item_key, asset_id)
);
CREATE TABLE model_revisions (
    item_key TEXT NOT NULL REFERENCES items (key),
    revision TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    completed_at TEXT,
    PRIMARY KEY (item_key, revision)
);
CREATE TABLE model_files (
    item_key TEXT NOT NULL,
    revision TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs (sha256),
    PRIMARY KEY (item_key, revision, path),
    FOREIGN KEY (item_key, revision) REFERENCES model_revisions (item_key, revision)
);
CREATE TABLE alerts (
    id INTEGER PRIMARY KEY,
    item_key TEXT REFERENCES items (key),
    created_at TEXT NOT NULL,
    message TEXT NOT NULL,
    delivered_at TEXT
);
CREATE TABLE passes (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    items INTEGER,
    failures INTEGER
);
CREATE TABLE flags (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
",
    r"
ALTER TABLE items ADD COLUMN default_branch TEXT;
",
    r"
ALTER TABLE git_ref_changes ADD COLUMN forced INTEGER;
UPDATE git_ref_changes SET forced = 0
FROM (SELECT item_key, snapshot, ref_name,
             LAG(oid) OVER (PARTITION BY item_key, ref_name ORDER BY snapshot) AS previous_oid
      FROM git_ref_changes) AS history
WHERE git_ref_changes.item_key = history.item_key
  AND git_ref_changes.snapshot = history.snapshot
  AND git_ref_changes.ref_name = history.ref_name
  AND (git_ref_changes.oid IS NULL OR history.previous_oid IS NULL);
CREATE INDEX git_ref_changes_forced ON git_ref_changes (item_key, snapshot) WHERE forced = 1;
ALTER TABLE items ADD COLUMN git_bytes INTEGER NOT NULL DEFAULT 0;
",
    r"
ALTER TABLE items ADD COLUMN failing_since TEXT;
UPDATE items SET failing_since = last_checked_at WHERE consecutive_failures > 0;
",
    r"
ALTER TABLE alerts ADD COLUMN severity TEXT
    CHECK (severity IN ('critical', 'warning', 'recovered', 'info'));
ALTER TABLE alerts ADD COLUMN title TEXT;
ALTER TABLE alerts ADD COLUMN description TEXT;
ALTER TABLE alerts ADD COLUMN fields TEXT;
",
    r"
ALTER TABLE blobs ADD COLUMN uploaded_at TEXT;
ALTER TABLE blobs ADD COLUMN uploaded_size INTEGER;
ALTER TABLE blobs ADD COLUMN verified_at TEXT;
",
];

/// The flag that holds the id of the newest alert the owner has seen, on any device.
const ALERTS_SEEN_FLAG: &str = "alerts_seen_through";

/// The connection pool to `mirrorwatch.db`.
#[derive(Debug, Clone)]
pub struct Database {
    pool: SqlitePool,
}

/// What the database holds about one item between passes.
#[derive(Debug, Clone)]
pub struct ItemState {
    /// What the site last said.
    pub availability: Availability,
    /// Failed checks since the last success.
    pub consecutive_failures: u32,
    /// The `ETag` of the first page of releases after the last complete scan.
    pub releases_etag: Option<String>,
    /// When the releases were last read in full, ignoring the `ETag`.
    pub releases_scanned_at: Option<Timestamp>,
    /// The last Hugging Face revision kept in full.
    pub model_revision: Option<String>,
    /// When a check last found the item up and kept what changed.
    pub last_success_at: Option<String>,
    /// Whether a Git LFS fetch is still owed for refs a snapshot already kept.
    pub lfs_pending: bool,
}

/// A ref that moved, appeared or disappeared upstream since the last snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefChange {
    /// The full ref name, such as `refs/heads/main`.
    pub name: String,
    /// The object it now names, or `None` once it's gone upstream.
    pub oid: Option<String>,
    /// Whether it moved to a commit that doesn't contain the one it named before. `Some(false)`
    /// for a ref that appeared or disappeared; `None` while git hasn't said, which a later pass
    /// fills in.
    pub forced: Option<bool>,
}

/// A recorded move of a ref whose `forced` is still unknown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnmarkedMove {
    /// The item's key.
    pub item_key: String,
    /// The repository, `owner/name`.
    pub repo: String,
    /// The snapshot that kept the move.
    pub snapshot: String,
    /// The full ref name.
    pub ref_name: String,
    /// What it named before.
    pub previous_oid: String,
    /// What it named after.
    pub oid: String,
}

/// A release as GitHub lists it, apart from its assets.
#[derive(Debug, Clone)]
pub struct ReleaseRecord<'release> {
    /// GitHub's id for the release.
    pub id: u64,
    /// The tag it's attached to.
    pub tag_name: &'release str,
    /// Its title.
    pub name: Option<&'release str>,
    /// Its notes.
    pub body: Option<&'release str>,
    /// Whether it's a draft.
    pub draft: bool,
    /// Whether it's a prerelease.
    pub prerelease: bool,
    /// When it was published.
    pub published_at: Option<&'release str>,
}

/// One stored file's entry in `blobs`.
#[derive(Debug, Clone, Copy)]
pub struct BlobRecord {
    /// Its digest.
    pub sha256: Sha256Digest,
    /// Its size as downloaded.
    pub size: u64,
    /// Its size on disk.
    pub stored_size: u64,
    /// Whether it's stored compressed.
    pub compressed: bool,
}

/// A stored file and its copy in the bucket, if it has one.
#[derive(Debug, Clone)]
pub struct BlobCopies {
    /// What the data disk holds, or held before the file went to the bucket only.
    pub record: BlobRecord,
    /// The size of its encrypted object in the bucket, once its upload was confirmed.
    pub uploaded_size: Option<u64>,
    /// When its object was last downloaded and found whole, as RFC 3339.
    pub verified_at: Option<String>,
}

/// An alert waiting to be sent.
#[derive(Debug, Clone)]
pub struct PendingAlert {
    /// Its row.
    pub id: i64,
    /// The item it's about, or `None` for a service alert.
    pub item_key: Option<String>,
    /// When it was queued.
    pub created_at: Timestamp,
    /// Its summary, as the `message` column holds it.
    pub message: String,
    /// Its card. An alert queued before cards existed gets [`AlertCard::legacy`].
    pub card: AlertCard,
}

/// The current run of failed checks of an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FailureRun {
    /// Failed checks in a row.
    pub count: u32,
    /// When the first of them ran.
    pub since: Option<Timestamp>,
}

fn blob_copies(row: &SqliteRow) -> Result<BlobCopies> {
    let sha256: String = row.try_get("sha256")?;
    let encoding: String = row.try_get("encoding")?;
    let uploaded_size: Option<i64> = row.try_get("uploaded_size")?;
    Ok(BlobCopies {
        record: BlobRecord {
            sha256: Sha256Digest::from_hex(&sha256)?,
            size: u64::try_from(row.try_get::<i64, _>("size")?)?,
            stored_size: u64::try_from(row.try_get::<i64, _>("stored_size")?)?,
            compressed: match encoding.as_str() {
                "zstd" => true,
                "raw" => false,
                other => bail!("blob {sha256} has an unknown encoding {other:?}"),
            },
        },
        uploaded_size: uploaded_size.map(u64::try_from).transpose()?,
        verified_at: row.try_get("verified_at")?,
    })
}

/// Stores a size in an `INTEGER` column, which holds a signed 64-bit number.
fn to_sql(size: u64) -> Result<i64> {
    use anyhow::Context as _;

    i64::try_from(size).context("a size past 2^63 bytes")
}

impl Database {
    /// The pool, for the dashboard's read-only queries.
    pub(crate) fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Opens `path`, creating it when it doesn't exist, and brings its schema up to date.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be opened or created, or a migration fails.
    pub async fn open(path: &Path) -> Result<Self> {
        use std::str::FromStr as _;

        let options = SqliteConnectOptions::from_str("sqlite:")?
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(30));
        let pool = SqlitePoolOptions::new()
            .max_connections(u32::try_from(MAX_PARALLEL_CHECKS + 4)?)
            .connect_with(options)
            .await?;
        let database = Self { pool };
        database.migrate().await?;
        Ok(database)
    }

    /// A transaction that takes the write lock as it begins, waiting under the busy timeout
    /// while another connection holds it. A plain `BEGIN` takes the lock at its first write,
    /// and fails at once instead of waiting when another connection wrote since it first read,
    /// as items checked at once do.
    async fn write(&self) -> Result<Transaction<'static, Sqlite>> {
        Ok(self.pool.begin_with("BEGIN IMMEDIATE").await?)
    }

    async fn migrate(&self) -> Result<()> {
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&self.pool)
            .await?;
        let Ok(applied) = usize::try_from(version) else {
            bail!("the database has a negative schema version {version}");
        };
        if applied > MIGRATIONS.len() {
            bail!(
                "the database has schema version {applied}, newer than this release's {}",
                MIGRATIONS.len()
            );
        }
        for (index, script) in MIGRATIONS.iter().enumerate().skip(applied) {
            let mut transaction = self.write().await?;
            sqlx::raw_sql(*script).execute(&mut *transaction).await?;
            sqlx::raw_sql(AssertSqlSafe(format!(
                "PRAGMA user_version = {}",
                index + 1
            )))
            .execute(&mut *transaction)
            .await?;
            transaction.commit().await?;
        }
        Ok(())
    }

    /// Makes the `items` table match the watchlist: new entries are added, entries already
    /// there get the watchlist's note, and items no longer listed stay, marked unwatched.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn sync_watchlist(&self, entries: &[Entry], now: Timestamp) -> Result<()> {
        let mut transaction = self.write().await?;
        sqlx::query("UPDATE items SET watched = 0")
            .execute(&mut *transaction)
            .await?;
        for entry in entries {
            sqlx::query(
                "INSERT INTO items (key, kind, name, note, added_at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (key) DO UPDATE SET watched = 1, note = excluded.note",
            )
            .bind(entry.item.key())
            .bind(entry.item.kind())
            .bind(entry.item.repo().to_string())
            .bind(entry.note.as_deref())
            .bind(now.rfc3339())
            .execute(&mut *transaction)
            .await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// What the database holds about `key`.
    ///
    /// # Errors
    ///
    /// Fails when the item isn't in the database, or on a database error.
    pub async fn item_state(&self, key: &str) -> Result<ItemState> {
        let row = sqlx::query(
            "SELECT availability, consecutive_failures, releases_etag,
                    releases_scanned_at, model_revision, last_success_at, lfs_pending
             FROM items WHERE key = ?",
        )
        .bind(key)
        .fetch_one(&self.pool)
        .await?;
        let scanned: Option<String> = row.try_get("releases_scanned_at")?;
        let failures: i64 = row.try_get("consecutive_failures")?;
        Ok(ItemState {
            availability: Availability::parse(row.try_get("availability")?)?,
            consecutive_failures: u32::try_from(failures).unwrap_or(u32::MAX),
            releases_etag: row.try_get("releases_etag")?,
            releases_scanned_at: scanned
                .as_deref()
                .map(Timestamp::parse_rfc3339)
                .transpose()?,
            model_revision: row.try_get("model_revision")?,
            last_success_at: row.try_get("last_success_at")?,
            lfs_pending: row.try_get("lfs_pending")?,
        })
    }

    /// Records what a check found about the item's availability and, in the same transaction,
    /// queues `alert`, so a crash can't record the change and lose its alert. The check goes on
    /// after it, so `last_checked_at` stays until the check has ended.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn observe(
        &self,
        key: &str,
        observation: &Observation,
        alert: Option<&AlertCard>,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        sqlx::query(
            "UPDATE items SET
                 availability_changed_at = CASE WHEN availability = ?2
                     THEN availability_changed_at ELSE ?4 END,
                 availability = ?2, availability_detail = ?3
             WHERE key = ?1",
        )
        .bind(key)
        .bind(observation.availability.as_str())
        .bind(observation.detail.as_deref())
        .bind(now.rfc3339())
        .execute(&mut *transaction)
        .await?;
        if let Some(card) = alert {
            insert_alert(&mut transaction, Some(key), card, now).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// When the last check of the item with `key` ended.
    ///
    /// # Errors
    ///
    /// Fails on a database error or a time that isn't RFC 3339.
    pub async fn last_checked_at(&self, key: &str) -> Result<Option<Timestamp>> {
        let checked: Option<String> =
            sqlx::query_scalar("SELECT last_checked_at FROM items WHERE key = ?")
                .bind(key)
                .fetch_one(&self.pool)
                .await?;
        checked.as_deref().map(Timestamp::parse_rfc3339).transpose()
    }

    /// Records a check that found the item down. It ends a run of failures without counting a
    /// success: nothing was kept, but the check itself worked.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_down(&self, key: &str, now: Timestamp) -> Result<()> {
        sqlx::query(
            "UPDATE items SET consecutive_failures = 0, failure_alerted = 0, last_error = NULL,
                 failing_since = NULL, last_checked_at = ?2
             WHERE key = ?1",
        )
        .bind(key)
        .bind(now.rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Notes that no Git LFS fetch is owed.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn clear_lfs_owed(&self, key: &str) -> Result<()> {
        sqlx::query("UPDATE items SET lfs_pending = 0 WHERE key = ?")
            .bind(key)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Records a check that found the item up and kept what changed. When failures before it
    /// had alerted, queues `recovered` in the same transaction.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_success(
        &self,
        key: &str,
        recovered: &AlertCard,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        let alerted: bool = sqlx::query_scalar("SELECT failure_alerted FROM items WHERE key = ?")
            .bind(key)
            .fetch_one(&mut *transaction)
            .await?;
        sqlx::query(
            "UPDATE items SET consecutive_failures = 0, failure_alerted = 0, last_error = NULL,
                 failing_since = NULL, last_success_at = ?2, last_checked_at = ?2
             WHERE key = ?1",
        )
        .bind(key)
        .bind(now.rfc3339())
        .execute(&mut *transaction)
        .await?;
        if alerted {
            insert_alert(&mut transaction, Some(key), recovered, now).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// Records a failed check, and returns the run of failures it continues or starts. The
    /// first failure of a run sets `failing_since`, and the ones after keep it; any check that
    /// doesn't fail clears it.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_failure(
        &self,
        key: &str,
        error: &str,
        now: Timestamp,
    ) -> Result<FailureRun> {
        let row = sqlx::query(
            "UPDATE items SET consecutive_failures = consecutive_failures + 1, last_error = ?2,
                 last_checked_at = ?3,
                 failing_since = CASE WHEN consecutive_failures = 0 OR failing_since IS NULL
                     THEN ?3 ELSE failing_since END
             WHERE key = ?1 RETURNING consecutive_failures, failing_since",
        )
        .bind(key)
        .bind(error)
        .bind(now.rfc3339())
        .fetch_one(&self.pool)
        .await?;
        let failures: i64 = row.try_get("consecutive_failures")?;
        let since: Option<String> = row.try_get("failing_since")?;
        Ok(FailureRun {
            count: u32::try_from(failures).unwrap_or(u32::MAX),
            since: since.as_deref().map(Timestamp::parse_rfc3339).transpose()?,
        })
    }

    /// Queues `card` for the current run of failures unless that run already alerted, and
    /// marks it alerted, in one transaction, so it alerts exactly once.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn alert_failures_once(
        &self,
        key: &str,
        card: &AlertCard,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        let marked = sqlx::query(
            "UPDATE items SET failure_alerted = 1 WHERE key = ? AND failure_alerted = 0",
        )
        .bind(key)
        .execute(&mut *transaction)
        .await?;
        if marked.rows_affected() == 1 {
            insert_alert(&mut transaction, Some(key), card, now).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// Every ref the item's upstream had at the last snapshot, by name.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn current_refs(&self, key: &str) -> Result<BTreeMap<String, String>> {
        let rows = sqlx::query(
            "SELECT ref_name, oid FROM git_ref_changes AS change
             WHERE item_key = ?1 AND snapshot = (
                 SELECT MAX(snapshot) FROM git_ref_changes
                 WHERE item_key = ?1 AND ref_name = change.ref_name)",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?;
        let mut refs = BTreeMap::new();
        for row in rows {
            let oid: Option<String> = row.try_get("oid")?;
            if let Some(oid) = oid {
                refs.insert(row.try_get("ref_name")?, oid);
            }
        }
        Ok(refs)
    }

    /// Records the branch upstream's `HEAD` names, or that it names none.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn set_default_branch(&self, key: &str, branch: Option<&str>) -> Result<()> {
        sqlx::query("UPDATE items SET default_branch = ? WHERE key = ?")
            .bind(branch)
            .bind(key)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The snapshot that recorded the ref's current value, or `None` when it was never recorded.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn latest_snapshot(&self, key: &str, ref_name: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "SELECT MAX(snapshot) FROM git_ref_changes WHERE item_key = ? AND ref_name = ?",
        )
        .bind(key)
        .bind(ref_name)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Records the refs a snapshot changed, that a Git LFS fetch is owed for them when
    /// `owes_lfs`, and queues `alert`, such as a force-push's, in one transaction, so a stop
    /// between them can't forget the fetch or lose the alert.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_ref_changes(
        &self,
        key: &str,
        snapshot: &str,
        changes: &[RefChange],
        owes_lfs: bool,
        alert: Option<&AlertCard>,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        if owes_lfs {
            sqlx::query("UPDATE items SET lfs_pending = 1 WHERE key = ?")
                .bind(key)
                .execute(&mut *transaction)
                .await?;
        }
        for change in changes {
            sqlx::query(
                "INSERT INTO git_ref_changes (item_key, snapshot, ref_name, oid, forced)
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(key)
            .bind(snapshot)
            .bind(&change.name)
            .bind(change.oid.as_deref())
            .bind(change.forced)
            .execute(&mut *transaction)
            .await?;
        }
        if let Some(card) = alert {
            insert_alert(&mut transaction, Some(key), card, now).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// Every recorded move of a GitHub repository's ref whose `forced` is unknown: one recorded
    /// before the column existed, or one git couldn't judge when it was kept. A ref that
    /// appeared is never unknown: the migration and each sync record it as not forced.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn unmarked_moves(&self) -> Result<Vec<UnmarkedMove>> {
        let rows = sqlx::query(
            "SELECT * FROM (
                 SELECT change.item_key, item.name, change.snapshot, change.ref_name, change.oid,
                        (SELECT earlier.oid FROM git_ref_changes AS earlier
                         WHERE earlier.item_key = change.item_key
                           AND earlier.ref_name = change.ref_name
                           AND earlier.snapshot < change.snapshot
                         ORDER BY earlier.snapshot DESC LIMIT 1) AS previous_oid
                 FROM git_ref_changes AS change JOIN items AS item ON item.key = change.item_key
                 WHERE change.forced IS NULL AND change.oid IS NOT NULL
                   AND item.kind = 'github')
             WHERE previous_oid IS NOT NULL
             ORDER BY item_key, snapshot, ref_name",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut moves = Vec::with_capacity(rows.len());
        for row in rows {
            moves.push(UnmarkedMove {
                item_key: row.try_get("item_key")?,
                repo: row.try_get("name")?,
                snapshot: row.try_get("snapshot")?,
                ref_name: row.try_get("ref_name")?,
                previous_oid: row.try_get("previous_oid")?,
                oid: row.try_get("oid")?,
            });
        }
        Ok(moves)
    }

    /// Records whether `change` rewrote history.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn set_forced(&self, change: &UnmarkedMove, forced: bool) -> Result<()> {
        sqlx::query(
            "UPDATE git_ref_changes SET forced = ?
             WHERE item_key = ? AND snapshot = ? AND ref_name = ?",
        )
        .bind(forced)
        .bind(&change.item_key)
        .bind(&change.snapshot)
        .bind(&change.ref_name)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// What is kept of the item: snapshots and release files of a repository, revisions and
    /// files of a model.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn kept(&self, key: &str) -> Result<Kept> {
        let row = sqlx::query(
            "SELECT
                 (SELECT COUNT(DISTINCT snapshot) FROM git_ref_changes WHERE item_key = ?1)
                     + (SELECT COUNT(*) FROM model_revisions WHERE item_key = ?1) AS versions,
                 (SELECT COUNT(*) FROM release_assets WHERE item_key = ?1)
                     + (SELECT COUNT(*) FROM model_files WHERE item_key = ?1) AS files",
        )
        .bind(key)
        .fetch_one(&self.pool)
        .await?;
        let versions: i64 = row.try_get("versions")?;
        let files: i64 = row.try_get("files")?;
        Ok(Kept {
            versions: u64::try_from(versions)?,
            files: u64::try_from(files)?,
        })
    }

    /// Records the bytes the item's git mirror takes on disk.
    ///
    /// # Errors
    ///
    /// Fails on a database error, or a size past 2^63 bytes.
    pub async fn set_git_bytes(&self, key: &str, bytes: u64) -> Result<()> {
        sqlx::query("UPDATE items SET git_bytes = ? WHERE key = ?")
            .bind(to_sql(bytes)?)
            .bind(key)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Records a stored file. Recording one already there changes nothing.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_blob(&self, blob: BlobRecord, now: Timestamp) -> Result<()> {
        sqlx::query(
            "INSERT INTO blobs (sha256, size, stored_size, encoding, stored_at)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (sha256) DO NOTHING",
        )
        .bind(blob.sha256.to_string())
        .bind(to_sql(blob.size)?)
        .bind(to_sql(blob.stored_size)?)
        .bind(if blob.compressed { "zstd" } else { "raw" })
        .bind(now.rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Every stored file and its copy in the bucket, oldest stored first.
    ///
    /// # Errors
    ///
    /// Fails on a database error or a malformed row.
    pub async fn blob_copies(&self) -> Result<Vec<BlobCopies>> {
        let rows = sqlx::query(
            "SELECT sha256, size, stored_size, encoding, uploaded_size, verified_at FROM blobs
             ORDER BY stored_at, sha256",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(blob_copies).collect()
    }

    /// The stored file with this digest and its copy in the bucket, if it's recorded.
    ///
    /// # Errors
    ///
    /// Fails on a database error or a malformed row.
    pub async fn blob(&self, sha256: Sha256Digest) -> Result<Option<BlobCopies>> {
        let row = sqlx::query(
            "SELECT sha256, size, stored_size, encoding, uploaded_size, verified_at FROM blobs
             WHERE sha256 = ?",
        )
        .bind(sha256.to_string())
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(blob_copies).transpose()
    }

    /// Records that the bucket holds the file with this digest, as an object of
    /// `uploaded_size` bytes.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn mark_uploaded(
        &self,
        sha256: Sha256Digest,
        uploaded_size: u64,
        now: Timestamp,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE blobs SET uploaded_at = ?, uploaded_size = ?, verified_at = NULL
             WHERE sha256 = ?",
        )
        .bind(now.rfc3339())
        .bind(to_sql(uploaded_size)?)
        .bind(sha256.to_string())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records that the bucket no longer holds a usable copy of the file with this digest.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn mark_not_uploaded(&self, sha256: Sha256Digest) -> Result<()> {
        sqlx::query(
            "UPDATE blobs SET uploaded_at = NULL, uploaded_size = NULL, verified_at = NULL
             WHERE sha256 = ?",
        )
        .bind(sha256.to_string())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records that the object of the file with this digest was downloaded and found whole.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn mark_verified(&self, sha256: Sha256Digest, now: Timestamp) -> Result<()> {
        sqlx::query("UPDATE blobs SET verified_at = ? WHERE sha256 = ?")
            .bind(now.rfc3339())
            .bind(sha256.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Forgets every copy in the bucket, as when the bucket settings are cleared once the data
    /// disk holds every file again. The objects stay in the bucket.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn forget_uploads(&self) -> Result<()> {
        sqlx::query(
            "UPDATE blobs SET uploaded_at = NULL, uploaded_size = NULL, verified_at = NULL
             WHERE uploaded_size IS NOT NULL",
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// How many stored files the bucket holds.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn uploaded_count(&self) -> Result<u64> {
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM blobs WHERE uploaded_size IS NOT NULL")
                .fetch_one(&self.pool)
                .await?;
        Ok(u64::try_from(count)?)
    }

    /// Writes a consistent copy of the database to `path`, which must not exist, while the
    /// service goes on writing.
    ///
    /// # Errors
    ///
    /// Fails on a database error, or when `path` isn't valid UTF-8.
    pub async fn copy_to(&self, path: &Path) -> Result<()> {
        let Some(path) = path.to_str() else {
            bail!("{} isn't valid UTF-8", path.display());
        };
        sqlx::query("VACUUM INTO ?")
            .bind(path)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Records a release, or updates its title, notes and flags.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_release(
        &self,
        key: &str,
        release: &ReleaseRecord<'_>,
        now: Timestamp,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO releases (item_key, release_id, tag_name, name, body, draft, prerelease,
                 published_at, first_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (item_key, release_id) DO UPDATE SET tag_name = excluded.tag_name,
                 name = excluded.name, body = excluded.body, draft = excluded.draft,
                 prerelease = excluded.prerelease, published_at = excluded.published_at",
        )
        .bind(key)
        .bind(to_sql(release.id)?)
        .bind(release.tag_name)
        .bind(release.name)
        .bind(release.body)
        .bind(release.draft)
        .bind(release.prerelease)
        .bind(release.published_at)
        .bind(now.rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The digest of the release asset with GitHub's id `asset_id`, when it's recorded.
    ///
    /// # Errors
    ///
    /// Fails on a database error, or a stored digest that isn't hex.
    pub async fn asset_sha256(&self, key: &str, asset_id: u64) -> Result<Option<Sha256Digest>> {
        let found: Option<String> = sqlx::query_scalar(
            "SELECT sha256 FROM release_assets WHERE item_key = ? AND asset_id = ?",
        )
        .bind(key)
        .bind(to_sql(asset_id)?)
        .fetch_optional(&self.pool)
        .await?;
        found.as_deref().map(Sha256Digest::from_hex).transpose()
    }

    /// Records a kept release asset. Its blob must be recorded first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_asset(
        &self,
        key: &str,
        release_id: u64,
        asset_id: u64,
        name: &str,
        blob: BlobRecord,
        now: Timestamp,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO release_assets (item_key, asset_id, release_id, name, size, sha256,
                 stored_at)
             VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (item_key, asset_id) DO NOTHING",
        )
        .bind(key)
        .bind(to_sql(asset_id)?)
        .bind(to_sql(release_id)?)
        .bind(name)
        .bind(to_sql(blob.size)?)
        .bind(blob.sha256.to_string())
        .bind(now.rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records the `ETag` of a complete scan of the releases, and when the scan read every page.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn set_releases_scanned(
        &self,
        key: &str,
        etag: Option<&str>,
        full_scan_at: Option<Timestamp>,
    ) -> Result<()> {
        sqlx::query(
            "UPDATE items SET releases_etag = ?2,
                 releases_scanned_at = COALESCE(?3, releases_scanned_at)
             WHERE key = ?1",
        )
        .bind(key)
        .bind(etag)
        .bind(full_scan_at.map(Timestamp::rfc3339))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Records that mirrorwatch saw `revision` of a model.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_model_revision(
        &self,
        key: &str,
        revision: &str,
        now: Timestamp,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO model_revisions (item_key, revision, first_seen_at) VALUES (?, ?, ?)
             ON CONFLICT (item_key, revision) DO NOTHING",
        )
        .bind(key)
        .bind(revision)
        .bind(now.rfc3339())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The digest of the file at `path` in `revision`, when it's recorded.
    ///
    /// # Errors
    ///
    /// Fails on a database error, or a stored digest that isn't hex.
    pub async fn model_file_sha256(
        &self,
        key: &str,
        revision: &str,
        path: &str,
    ) -> Result<Option<Sha256Digest>> {
        let found: Option<String> = sqlx::query_scalar(
            "SELECT sha256 FROM model_files WHERE item_key = ? AND revision = ? AND path = ?",
        )
        .bind(key)
        .bind(revision)
        .bind(path)
        .fetch_optional(&self.pool)
        .await?;
        found.as_deref().map(Sha256Digest::from_hex).transpose()
    }

    /// Records a kept file of a model revision. Its blob must be recorded first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn record_model_file(
        &self,
        key: &str,
        revision: &str,
        path: &str,
        blob: BlobRecord,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO model_files (item_key, revision, path, size, sha256)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT (item_key, revision, path) DO NOTHING",
        )
        .bind(key)
        .bind(revision)
        .bind(path)
        .bind(to_sql(blob.size)?)
        .bind(blob.sha256.to_string())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Marks `revision` kept in full, so the next pass skips it until the model changes.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn complete_model_revision(
        &self,
        key: &str,
        revision: &str,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        sqlx::query(
            "UPDATE model_revisions SET completed_at = ? WHERE item_key = ? AND revision = ?",
        )
        .bind(now.rfc3339())
        .bind(key)
        .bind(revision)
        .execute(&mut *transaction)
        .await?;
        sqlx::query("UPDATE items SET model_revision = ? WHERE key = ?")
            .bind(revision)
            .bind(key)
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    /// Queues an alert. It stays queued until [`Database::mark_delivered`].
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn queue_alert(
        &self,
        key: Option<&str>,
        card: &AlertCard,
        now: Timestamp,
    ) -> Result<()> {
        let mut connection = self.pool.acquire().await?;
        insert_alert(&mut connection, key, card, now).await
    }

    /// Alerts not delivered yet, oldest first.
    ///
    /// # Errors
    ///
    /// Fails on a database error, or a stored card or time the database can't hold.
    pub async fn pending_alerts(&self) -> Result<Vec<PendingAlert>> {
        let rows = sqlx::query(
            "SELECT id, item_key, created_at, message, severity, title, description, fields
             FROM alerts WHERE delivered_at IS NULL ORDER BY id",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut alerts = Vec::with_capacity(rows.len());
        for row in rows {
            let item_key: Option<String> = row.try_get("item_key")?;
            let message: String = row.try_get("message")?;
            let card = stored_card(&row)?
                .unwrap_or_else(|| AlertCard::legacy(item_key.as_deref(), &message));
            alerts.push(PendingAlert {
                id: row.try_get("id")?,
                created_at: Timestamp::parse_rfc3339(row.try_get("created_at")?)?,
                item_key,
                message,
                card,
            });
        }
        Ok(alerts)
    }

    /// Moves the newest alert the owner has seen forward to `through`, never back and never past
    /// the newest alert there is, and returns where it stands.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn mark_alerts_seen(&self, through: i64) -> Result<i64> {
        let mut transaction = self.write().await?;
        let newest: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(id), 0) FROM alerts")
            .fetch_one(&mut *transaction)
            .await?;
        let seen = read_seen(&mut transaction).await?;
        let moved = seen.max(through.min(newest));
        if moved != seen {
            write_flag(&mut transaction, ALERTS_SEEN_FLAG, Some(&moved.to_string())).await?;
        }
        transaction.commit().await?;
        Ok(moved)
    }

    /// The id of the newest alert the owner has seen, or 0 when none.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn alerts_seen_through(&self) -> Result<i64> {
        let mut connection = self.pool.acquire().await?;
        read_seen(&mut connection).await
    }

    /// Marks an alert delivered.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn mark_delivered(&self, id: i64, now: Timestamp) -> Result<()> {
        sqlx::query("UPDATE alerts SET delivered_at = ? WHERE id = ?")
            .bind(now.rfc3339())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Queues `card` and sets the service-wide flag `name` to `value`, or clears it with
    /// `None`, in one transaction, so the flag that stops a repeat can't be lost from its alert.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn alert_and_set_flag(
        &self,
        card: &AlertCard,
        name: &str,
        value: Option<&str>,
        now: Timestamp,
    ) -> Result<()> {
        let mut transaction = self.write().await?;
        insert_alert(&mut transaction, None, card, now).await?;
        write_flag(&mut transaction, name, value).await?;
        transaction.commit().await?;
        Ok(())
    }

    /// The value of a service-wide flag, such as which problem last alerted.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn flag(&self, name: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar("SELECT value FROM flags WHERE name = ?")
            .bind(name)
            .fetch_optional(&self.pool)
            .await?)
    }

    /// Sets a service-wide flag, or clears it with `None`.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn set_flag(&self, name: &str, value: Option<&str>) -> Result<()> {
        let mut connection = self.pool.acquire().await?;
        write_flag(&mut connection, name, value).await
    }

    /// Records the start of a pass and returns its row.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn start_pass(&self, now: Timestamp) -> Result<i64> {
        Ok(
            sqlx::query_scalar("INSERT INTO passes (started_at) VALUES (?) RETURNING id")
                .bind(now.rfc3339())
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// Records the end of a pass.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn finish_pass(
        &self,
        id: i64,
        items: usize,
        failures: usize,
        now: Timestamp,
    ) -> Result<()> {
        sqlx::query("UPDATE passes SET finished_at = ?, items = ?, failures = ? WHERE id = ?")
            .bind(now.rfc3339())
            .bind(to_sql(u64::try_from(items)?)?)
            .bind(to_sql(u64::try_from(failures)?)?)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

/// Adds an alert to the queue: its card, and the card's summary in `message`, which anything
/// that reads only that column still understands.
async fn insert_alert(
    connection: &mut SqliteConnection,
    key: Option<&str>,
    card: &AlertCard,
    now: Timestamp,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO alerts (item_key, created_at, message, severity, title, description, fields)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(key)
    .bind(now.rfc3339())
    .bind(card.summary())
    .bind(card.severity.as_str())
    .bind(&card.title)
    .bind(&card.description)
    .bind(card.fields_json()?)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

/// The card in an alert row's `severity`, `title`, `description` and `fields`, or `None` for
/// an alert from before cards.
pub(crate) fn stored_card(row: &SqliteRow) -> Result<Option<AlertCard>> {
    let severity: Option<String> = row.try_get("severity")?;
    let fields: Option<String> = row.try_get("fields")?;
    AlertCard::from_columns(
        severity.as_deref(),
        row.try_get("title")?,
        row.try_get("description")?,
        fields.as_deref(),
    )
}

/// The seen marker, 0 when unset or unreadable as a number.
async fn read_seen(connection: &mut SqliteConnection) -> Result<i64> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM flags WHERE name = ?")
        .bind(ALERTS_SEEN_FLAG)
        .fetch_optional(&mut *connection)
        .await?;
    Ok(value.and_then(|value| value.parse().ok()).unwrap_or(0))
}

/// Sets a service-wide flag, or clears it with `None`.
async fn write_flag(
    connection: &mut SqliteConnection,
    name: &str,
    value: Option<&str>,
) -> Result<()> {
    match value {
        Some(value) => {
            sqlx::query(
                "INSERT INTO flags (name, value) VALUES (?, ?)
                 ON CONFLICT (name) DO UPDATE SET value = excluded.value",
            )
            .bind(name)
            .bind(value)
            .execute(&mut *connection)
            .await?
        }
        None => {
            sqlx::query("DELETE FROM flags WHERE name = ?")
                .bind(name)
                .execute(&mut *connection)
                .await?
        }
    };
    Ok(())
}
