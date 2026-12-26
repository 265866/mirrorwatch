//! The dashboard's read-only queries over `mirrorwatch.db`, shaped as the API returns them.
//! `crates/mirrorwatch/web/src/api/types.ts` mirrors these types.

use std::collections::BTreeMap;

use anyhow::Result;
use serde::Serialize;
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, SqlitePool};

use crate::alert_card::AlertCard;
use crate::database::{self, Database};
use crate::sha256_digest::Sha256Digest;

/// The most snapshots an item page lists.
const SNAPSHOT_LIMIT: i64 = 300;

/// The most alerts the alert page lists.
const ALERT_LIMIT: i64 = 500;

/// The most passes the API lists.
const PASS_LIMIT: i64 = 50;

/// Reads for the dashboard.
#[derive(Debug, Clone)]
pub struct DashboardQuery {
    pool: SqlitePool,
}

/// One watched item.
#[derive(Debug, Clone, Serialize)]
pub struct ItemSummary {
    key: String,
    kind: String,
    name: String,
    note: Option<String>,
    watched: bool,
    availability: String,
    availability_detail: Option<String>,
    availability_changed_at: Option<String>,
    last_checked_at: Option<String>,
    last_success_at: Option<String>,
    consecutive_failures: i64,
    failing_since: Option<String>,
    last_error: Option<String>,
    versions: i64,
    files: i64,
    newest_snapshot: Option<String>,
    stored_bytes: i64,
    git_bytes: i64,
    rewritten: Option<Rewrite>,
}

/// The newest change to one of an item's refs that rewrote history.
#[derive(Debug, Clone, Serialize)]
pub struct Rewrite {
    #[serde(rename = "ref")]
    name: String,
    from: String,
    to: String,
    snapshot: String,
    at: String,
}

/// A ref a snapshot changed.
#[derive(Debug, Clone, Serialize)]
pub struct RefChangeView {
    #[serde(rename = "ref")]
    name: String,
    oid: Option<String>,
    previous_oid: Option<String>,
    forced: bool,
}

/// A snapshot and what it changed.
#[derive(Debug, Clone, Serialize)]
pub struct SnapshotView {
    name: String,
    taken_at: String,
    changes: Vec<RefChangeView>,
}

/// A ref as it stood at a snapshot.
#[derive(Debug, Clone, Serialize)]
pub struct RefState {
    #[serde(rename = "ref")]
    name: String,
    oid: String,
    snapshot: String,
}

/// A stored file's digest and sizes.
#[derive(Debug, Clone, Serialize)]
pub struct StoredFileView {
    sha256: String,
    size: i64,
    stored_size: i64,
    compressed: bool,
}

/// A release file.
#[derive(Debug, Clone, Serialize)]
pub struct AssetView {
    id: i64,
    name: String,
    #[serde(flatten)]
    stored: StoredFileView,
}

/// A release with its files.
#[derive(Debug, Clone, Serialize)]
pub struct ReleaseView {
    id: i64,
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    draft: bool,
    prerelease: bool,
    published_at: Option<String>,
    assets: Vec<AssetView>,
}

/// A model file.
#[derive(Debug, Clone, Serialize)]
pub struct ModelFileView {
    path: String,
    #[serde(flatten)]
    stored: StoredFileView,
}

/// A model revision with its files.
#[derive(Debug, Clone, Serialize)]
pub struct RevisionView {
    revision: String,
    first_seen_at: String,
    completed_at: Option<String>,
    files: Vec<ModelFileView>,
}

/// A kept release file or model file, for an archive of a release or a revision.
#[derive(Debug, Clone)]
pub struct KeptFile {
    /// Its name in a release, or its path in a model.
    pub path: String,
    /// Its digest, which finds it in the blob store.
    pub sha256: Sha256Digest,
    /// Its size, decompressed.
    pub size: u64,
    /// When it was stored, as RFC 3339.
    pub stored_at: String,
    /// Whether it's stored zstd-compressed.
    pub compressed: bool,
    /// Whether the bucket holds a copy.
    pub uploaded: bool,
}

/// A release and its kept files.
#[derive(Debug, Clone)]
pub struct KeptRelease {
    /// The tag it's attached to.
    pub tag_name: String,
    /// Its kept files, by name.
    pub files: Vec<KeptFile>,
}

/// An alert.
#[derive(Debug, Clone, Serialize)]
pub struct AlertView {
    id: i64,
    item_key: Option<String>,
    created_at: String,
    message: String,
    delivered_at: Option<String>,
    card: Option<AlertCard>,
}

/// A pass over the watchlist.
#[derive(Debug, Clone, Serialize)]
pub struct PassView {
    id: i64,
    started_at: String,
    finished_at: Option<String>,
    items: Option<i64>,
    failures: Option<i64>,
}

/// The summary query, with `{filter}` replaced by a `WHERE` clause or nothing.
const SUMMARY: &str = "
SELECT i.key, i.kind, i.name, i.note, i.watched, i.availability, i.availability_detail,
       i.availability_changed_at, i.last_checked_at, i.last_success_at, i.consecutive_failures,
       i.failing_since,
       i.last_error,
       CASE i.kind
           WHEN 'github' THEN (SELECT COUNT(DISTINCT snapshot) FROM git_ref_changes
                               WHERE item_key = i.key)
           ELSE (SELECT COUNT(*) FROM model_revisions WHERE item_key = i.key)
       END AS versions,
       CASE i.kind
           WHEN 'github' THEN (SELECT COUNT(*) FROM release_assets WHERE item_key = i.key)
           ELSE (SELECT COUNT(*) FROM model_files WHERE item_key = i.key)
       END AS files,
       (SELECT MAX(snapshot) FROM git_ref_changes WHERE item_key = i.key) AS newest_snapshot,
       (SELECT COALESCE(SUM(b.stored_size), 0) FROM blobs AS b WHERE b.sha256 IN (
            SELECT sha256 FROM release_assets WHERE item_key = i.key
            UNION SELECT sha256 FROM model_files WHERE item_key = i.key)) AS stored_bytes,
       i.git_bytes,
       rewrite.ref_name AS rewrite_ref, rewrite.oid AS rewrite_to,
       rewrite.snapshot AS rewrite_snapshot,
       (SELECT earlier.oid FROM git_ref_changes AS earlier
        WHERE earlier.item_key = rewrite.item_key AND earlier.ref_name = rewrite.ref_name
          AND earlier.snapshot < rewrite.snapshot
        ORDER BY earlier.snapshot DESC LIMIT 1) AS rewrite_from
FROM items AS i
LEFT JOIN git_ref_changes AS rewrite ON rewrite.rowid = (
    SELECT rowid FROM git_ref_changes
    WHERE item_key = i.key AND forced = 1
    ORDER BY snapshot DESC, ref_name LIMIT 1)";

fn summary(row: &SqliteRow) -> Result<ItemSummary> {
    Ok(ItemSummary {
        key: row.try_get("key")?,
        kind: row.try_get("kind")?,
        name: row.try_get("name")?,
        note: row.try_get("note")?,
        watched: row.try_get("watched")?,
        availability: row.try_get("availability")?,
        availability_detail: row.try_get("availability_detail")?,
        availability_changed_at: row.try_get("availability_changed_at")?,
        last_checked_at: row.try_get("last_checked_at")?,
        last_success_at: row.try_get("last_success_at")?,
        consecutive_failures: row.try_get("consecutive_failures")?,
        failing_since: row.try_get("failing_since")?,
        last_error: row.try_get("last_error")?,
        versions: row.try_get("versions")?,
        files: row.try_get("files")?,
        newest_snapshot: row.try_get("newest_snapshot")?,
        stored_bytes: row.try_get("stored_bytes")?,
        git_bytes: row.try_get("git_bytes")?,
        rewritten: rewrite(row)?,
    })
}

/// The `rewrite_*` columns of the summary query, when the item has a forced change.
fn rewrite(row: &SqliteRow) -> Result<Option<Rewrite>> {
    let name: Option<String> = row.try_get("rewrite_ref")?;
    let to: Option<String> = row.try_get("rewrite_to")?;
    let from: Option<String> = row.try_get("rewrite_from")?;
    let snapshot: Option<String> = row.try_get("rewrite_snapshot")?;
    let (Some(name), Some(to), Some(from), Some(snapshot)) = (name, to, from, snapshot) else {
        return Ok(None);
    };
    Ok(Some(Rewrite {
        name,
        from,
        to,
        at: snapshot_time(&snapshot),
        snapshot,
    }))
}

fn kept(row: &SqliteRow) -> Result<KeptFile> {
    let sha256: String = row.try_get("sha256")?;
    let size: i64 = row.try_get("size")?;
    let encoding: String = row.try_get("encoding")?;
    let uploaded_size: Option<i64> = row.try_get("uploaded_size")?;
    Ok(KeptFile {
        path: row.try_get("path")?,
        sha256: Sha256Digest::from_hex(&sha256)?,
        size: u64::try_from(size)?,
        stored_at: row.try_get("stored_at")?,
        compressed: encoding == "zstd",
        uploaded: uploaded_size.is_some(),
    })
}

fn stored(row: &SqliteRow) -> Result<StoredFileView> {
    let encoding: String = row.try_get("encoding")?;
    Ok(StoredFileView {
        sha256: row.try_get("sha256")?,
        size: row.try_get("size")?,
        stored_size: row.try_get("stored_size")?,
        compressed: encoding == "zstd",
    })
}

/// The RFC 3339 time a snapshot name such as `20261201T184646Z-001` stands for.
fn snapshot_time(name: &str) -> String {
    let digits = name.get(..16).unwrap_or(name);
    match (
        digits.get(0..4),
        digits.get(4..6),
        digits.get(6..8),
        digits.get(9..11),
        digits.get(11..13),
        digits.get(13..15),
    ) {
        (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) => {
            format!("{year}-{month}-{day}T{hour}:{minute}:{second}Z")
        }
        _ => name.to_owned(),
    }
}

impl DashboardQuery {
    /// Queries over `database`.
    #[must_use]
    pub fn new(database: &Database) -> Self {
        Self {
            pool: database.pool().clone(),
        }
    }

    /// Every item, watched ones first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn items(&self) -> Result<Vec<ItemSummary>> {
        let query = format!("{SUMMARY} ORDER BY i.watched DESC, i.key");
        let rows = sqlx::query(sqlx::AssertSqlSafe(query))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(summary).collect()
    }

    /// The item with `key`, if there is one.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn item(&self, key: &str) -> Result<Option<ItemSummary>> {
        let query = format!("{SUMMARY} WHERE i.key = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(key)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(summary).transpose()
    }

    /// The newest snapshots of `key` with what each changed, what each changed ref named before,
    /// and whether it rewrote history, newest first. A move git hasn't judged yet reads as not
    /// forced.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn snapshots(&self, key: &str) -> Result<Vec<SnapshotView>> {
        let rows = sqlx::query(
            "SELECT snapshot, ref_name, oid, previous_oid, COALESCE(forced, 0) AS forced FROM (
                 SELECT snapshot, ref_name, oid, forced,
                        LAG(oid) OVER (PARTITION BY ref_name ORDER BY snapshot) AS previous_oid
                 FROM git_ref_changes WHERE item_key = ?1)
             WHERE snapshot IN (
                 SELECT DISTINCT snapshot FROM git_ref_changes WHERE item_key = ?1
                 ORDER BY snapshot DESC LIMIT ?2)
             ORDER BY snapshot DESC, ref_name",
        )
        .bind(key)
        .bind(SNAPSHOT_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        let mut snapshots: Vec<SnapshotView> = Vec::new();
        for row in rows {
            let name: String = row.try_get("snapshot")?;
            let change = RefChangeView {
                name: row.try_get("ref_name")?,
                oid: row.try_get("oid")?,
                previous_oid: row.try_get("previous_oid")?,
                forced: row.try_get("forced")?,
            };
            match snapshots.last_mut() {
                Some(last) if last.name == name => last.changes.push(change),
                _ => snapshots.push(SnapshotView {
                    taken_at: snapshot_time(&name),
                    name,
                    changes: vec![change],
                }),
            }
        }
        Ok(snapshots)
    }

    /// Every ref of `key` as it stood at `snapshot`, or now with `None`.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn refs_at(&self, key: &str, snapshot: Option<&str>) -> Result<Vec<RefState>> {
        let rows = sqlx::query(
            "SELECT ref_name, oid, snapshot FROM git_ref_changes AS change
             WHERE item_key = ?1 AND oid IS NOT NULL AND snapshot = (
                 SELECT MAX(snapshot) FROM git_ref_changes
                 WHERE item_key = ?1 AND ref_name = change.ref_name AND snapshot <= ?2)
             ORDER BY ref_name",
        )
        .bind(key)
        .bind(snapshot.unwrap_or("~"))
        .fetch_all(&self.pool)
        .await?;
        let mut refs = Vec::with_capacity(rows.len());
        for row in rows {
            refs.push(RefState {
                name: row.try_get("ref_name")?,
                oid: row.try_get("oid")?,
                snapshot: row.try_get("snapshot")?,
            });
        }
        Ok(refs)
    }

    /// The releases of `key` with their kept files, newest first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn releases(&self, key: &str) -> Result<Vec<ReleaseView>> {
        let releases = sqlx::query(
            "SELECT release_id, tag_name, name, body, draft, prerelease, published_at
             FROM releases WHERE item_key = ?
             ORDER BY COALESCE(published_at, first_seen_at) DESC, release_id DESC",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?;
        let assets = sqlx::query(
            "SELECT a.release_id, a.asset_id, a.name, b.sha256, b.size, b.stored_size, b.encoding
             FROM release_assets AS a JOIN blobs AS b ON b.sha256 = a.sha256
             WHERE a.item_key = ? ORDER BY a.name",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?;
        let mut by_release: BTreeMap<i64, Vec<AssetView>> = BTreeMap::new();
        for row in &assets {
            by_release
                .entry(row.try_get("release_id")?)
                .or_default()
                .push(AssetView {
                    id: row.try_get("asset_id")?,
                    name: row.try_get("name")?,
                    stored: stored(row)?,
                });
        }
        let mut views = Vec::with_capacity(releases.len());
        for row in releases {
            let id: i64 = row.try_get("release_id")?;
            views.push(ReleaseView {
                id,
                tag_name: row.try_get("tag_name")?,
                name: row.try_get("name")?,
                body: row.try_get("body")?,
                draft: row.try_get("draft")?,
                prerelease: row.try_get("prerelease")?,
                published_at: row.try_get("published_at")?,
                assets: by_release.remove(&id).unwrap_or_default(),
            });
        }
        Ok(views)
    }

    /// The release `release_id` of `key` with its kept files, or `None` when there's no such
    /// release.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn release_files(&self, key: &str, release_id: i64) -> Result<Option<KeptRelease>> {
        let tag_name: Option<String> = sqlx::query_scalar(
            "SELECT tag_name FROM releases WHERE item_key = ? AND release_id = ?",
        )
        .bind(key)
        .bind(release_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(tag_name) = tag_name else {
            return Ok(None);
        };
        let rows = sqlx::query(
            "SELECT a.name AS path, b.sha256, b.size, b.stored_at, b.encoding, b.uploaded_size
             FROM release_assets AS a JOIN blobs AS b ON b.sha256 = a.sha256
             WHERE a.item_key = ? AND a.release_id = ? ORDER BY a.name",
        )
        .bind(key)
        .bind(release_id)
        .fetch_all(&self.pool)
        .await?;
        let files: Result<Vec<KeptFile>> = rows.iter().map(kept).collect();
        Ok(Some(KeptRelease {
            tag_name,
            files: files?,
        }))
    }

    /// The kept files of `key`'s revision `revision`, by path, or `None` when there's no such
    /// revision. A revision not yet kept in full gives the files kept so far.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn revision_files(&self, key: &str, revision: &str) -> Result<Option<Vec<KeptFile>>> {
        let known: Option<i64> =
            sqlx::query_scalar("SELECT 1 FROM model_revisions WHERE item_key = ? AND revision = ?")
                .bind(key)
                .bind(revision)
                .fetch_optional(&self.pool)
                .await?;
        if known.is_none() {
            return Ok(None);
        }
        let rows = sqlx::query(
            "SELECT f.path, b.sha256, b.size, b.stored_at, b.encoding, b.uploaded_size
             FROM model_files AS f JOIN blobs AS b ON b.sha256 = f.sha256
             WHERE f.item_key = ? AND f.revision = ? ORDER BY f.path",
        )
        .bind(key)
        .bind(revision)
        .fetch_all(&self.pool)
        .await?;
        let files: Result<Vec<KeptFile>> = rows.iter().map(kept).collect();
        Ok(Some(files?))
    }

    /// The revisions of `key` with their kept files, newest first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn revisions(&self, key: &str) -> Result<Vec<RevisionView>> {
        let revisions = sqlx::query(
            "SELECT revision, first_seen_at, completed_at FROM model_revisions
             WHERE item_key = ? ORDER BY first_seen_at DESC, revision",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?;
        let files = sqlx::query(
            "SELECT f.revision, f.path, b.sha256, b.size, b.stored_size, b.encoding
             FROM model_files AS f JOIN blobs AS b ON b.sha256 = f.sha256
             WHERE f.item_key = ? ORDER BY f.path",
        )
        .bind(key)
        .fetch_all(&self.pool)
        .await?;
        let mut by_revision: BTreeMap<String, Vec<ModelFileView>> = BTreeMap::new();
        for row in &files {
            by_revision
                .entry(row.try_get("revision")?)
                .or_default()
                .push(ModelFileView {
                    path: row.try_get("path")?,
                    stored: stored(row)?,
                });
        }
        let mut views = Vec::with_capacity(revisions.len());
        for row in revisions {
            let revision: String = row.try_get("revision")?;
            views.push(RevisionView {
                files: by_revision.remove(&revision).unwrap_or_default(),
                revision,
                first_seen_at: row.try_get("first_seen_at")?,
                completed_at: row.try_get("completed_at")?,
            });
        }
        Ok(views)
    }

    /// The newest alerts, newest first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn alerts(&self) -> Result<Vec<AlertView>> {
        let rows = sqlx::query(
            "SELECT id, item_key, created_at, message, delivered_at, severity, title,
                    description, fields
             FROM alerts ORDER BY id DESC LIMIT ?",
        )
        .bind(ALERT_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        let mut alerts = Vec::with_capacity(rows.len());
        for row in rows {
            alerts.push(AlertView {
                id: row.try_get("id")?,
                item_key: row.try_get("item_key")?,
                created_at: row.try_get("created_at")?,
                message: row.try_get("message")?,
                delivered_at: row.try_get("delivered_at")?,
                card: database::stored_card(&row)?,
            });
        }
        Ok(alerts)
    }

    /// The newest passes, newest first.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn passes(&self) -> Result<Vec<PassView>> {
        let rows = sqlx::query(
            "SELECT id, started_at, finished_at, items, failures FROM passes
             ORDER BY id DESC LIMIT ?",
        )
        .bind(PASS_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        let mut passes = Vec::with_capacity(rows.len());
        for row in rows {
            passes.push(PassView {
                id: row.try_get("id")?,
                started_at: row.try_get("started_at")?,
                finished_at: row.try_get("finished_at")?,
                items: row.try_get("items")?,
                failures: row.try_get("failures")?,
            });
        }
        Ok(passes)
    }

    /// The branch upstream's `HEAD` named at the last check of `key`.
    ///
    /// # Errors
    ///
    /// Fails on a database error.
    pub async fn default_branch(&self, key: &str) -> Result<Option<String>> {
        let branch: Option<Option<String>> =
            sqlx::query_scalar("SELECT default_branch FROM items WHERE key = ?")
                .bind(key)
                .fetch_optional(&self.pool)
                .await?;
        Ok(branch.flatten())
    }

    /// A service-wide value the archiver keeps, such as the next pass's time.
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_names_read_as_times() {
        assert_eq!(
            snapshot_time("20261201T184646Z"),
            "2026-12-01T18:46:46Z",
            "plain"
        );
        assert_eq!(
            snapshot_time("20261201T184646Z-001"),
            "2026-12-01T18:46:46Z",
            "suffixed"
        );
        assert_eq!(
            snapshot_time("odd"),
            "odd",
            "an unknown form passes through"
        );
    }
}
