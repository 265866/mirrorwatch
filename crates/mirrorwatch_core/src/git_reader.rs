//! Reads a mirrored repository for the dashboard: trees, files, history and diffs, and
//! downloads streamed straight from git.

use std::io;
use std::process::Stdio;

use anyhow::{Result, bail};
use axum::body::Bytes;
use futures::future;
use futures::stream::{self, BoxStream};
use serde::Serialize;
use tokio::process::{Child, Command};
use tokio::task::JoinHandle;
use tokio_util::io::ReaderStream;

use crate::git_mirror::GitMirror;
use crate::repo_name::RepoName;

/// The most of a file shown as text.
const TEXT_LIMIT: u64 = 1 << 20;

/// The most of a diff returned.
const PATCH_LIMIT: u64 = 2 << 20;

/// The most of a directory listing or a page of history read.
const LISTING_LIMIT: u64 = 16 << 20;

/// Commits per page of history.
const LOG_PAGE: usize = 50;

/// The bytes looked at to decide whether a file is binary.
const BINARY_PROBE: usize = 8 << 10;

/// Separates the fields of `git log --format`.
const FIELD: char = '\u{1f}';

/// Separates the records of `git log --format`.
const RECORD: char = '\u{1e}';

/// Read access to the mirrors.
#[derive(Debug, Clone)]
pub struct GitReader {
    mirror: GitMirror,
}

/// An entry of a directory.
#[derive(Debug, Clone, Serialize)]
pub struct TreeEntry {
    name: String,
    path: String,
    #[serde(rename = "type")]
    kind: String,
    size: Option<u64>,
}

/// A file, as text when it is text.
#[derive(Debug, Clone, Serialize)]
pub struct BlobView {
    path: String,
    size: u64,
    binary: bool,
    text: Option<String>,
    truncated: bool,
}

/// A commit's summary.
#[derive(Debug, Clone, Serialize)]
pub struct Commit {
    oid: String,
    parents: Vec<String>,
    author: String,
    authored_at: String,
    subject: String,
}

/// A page of history.
#[derive(Debug, Clone, Serialize)]
pub struct Log {
    commits: Vec<Commit>,
    more: bool,
}

/// A unified diff.
#[derive(Debug, Clone, Serialize)]
pub struct Patch {
    commit: Option<Commit>,
    #[serde(rename = "patch")]
    diff: String,
    truncated: bool,
}

/// Two commits compared: the diff from one to the other, and the commits only one side has.
#[derive(Debug, Clone, Serialize)]
pub struct CompareView {
    #[serde(flatten)]
    patch: Patch,
    removed: Vec<Commit>,
    added: Vec<Commit>,
    more: bool,
}

/// What a prefix of a commit id names.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Resolution {
    /// The full id of the one commit it names.
    Commit(String),
    /// No commit.
    Missing,
    /// Several objects, which git won't choose between.
    Ambiguous,
}

/// An object id: 40 or 64 hex digits. Anything else could be read by git as an option or a
/// revision expression.
///
/// # Errors
///
/// Fails on any other text.
pub fn checked_oid(oid: &str) -> Result<&str> {
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("{oid:?} isn't an object id");
    }
    Ok(oid)
}

/// The start of a commit id: 4 to 40 hex digits, in lowercase. Like [`checked_oid`], it keeps
/// options and revision expressions from git.
///
/// # Errors
///
/// Fails on any other text.
pub fn checked_prefix(prefix: &str) -> Result<String> {
    if !(4..=40).contains(&prefix.len()) || !prefix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("{prefix:?} isn't 4 to 40 hex digits of a commit id");
    }
    Ok(prefix.to_ascii_lowercase())
}

/// A path inside a tree: parts split by `/`, none empty, `.` or `..`, and no NUL. The root is
/// the empty path.
///
/// # Errors
///
/// Fails on any other text.
pub fn checked_path(path: &str) -> Result<&str> {
    let path = path.trim_matches('/');
    if path.is_empty() {
        return Ok(path);
    }
    if path.contains('\0') || path.split('/').any(|part| matches!(part, "" | "." | "..")) {
        bail!("{path:?} isn't a path in the repository");
    }
    Ok(path)
}

impl GitReader {
    /// Reads the mirrors `mirror` keeps.
    #[must_use]
    pub fn new(mirror: GitMirror) -> Self {
        Self { mirror }
    }

    fn git(&self, repo: &RepoName) -> Command {
        let mut command = self.mirror.git(&self.mirror.repo_path(repo));
        command.stdin(Stdio::null());
        command
    }

    /// The entries of the directory at `path` in `oid`, directories first.
    ///
    /// # Errors
    ///
    /// Fails when `oid` or `path` is malformed, or git can't list it.
    pub async fn tree(&self, repo: &RepoName, oid: &str, path: &str) -> Result<Vec<TreeEntry>> {
        let path = checked_path(path)?;
        let oid = checked_oid(oid)?;
        let spec = if path.is_empty() {
            format!("{oid}^{{tree}}")
        } else {
            format!("{oid}:{path}")
        };
        self.expect_type(repo, &spec, "tree").await?;
        let mut command = self.git(repo);
        command.args(["ls-tree", "-z", "--long", oid]);
        if !path.is_empty() {
            command.arg("--").arg(format!("{path}/"));
        }
        let output = read_limited(&mut command, LISTING_LIMIT).await?;
        if output.truncated {
            bail!("the directory has too many entries to list");
        }
        let listing = String::from_utf8_lossy(&output.bytes);
        let mut entries = Vec::new();
        let records = listing.split('\0').filter(|record| !record.is_empty());
        for record in records {
            let Some((meta, full_path)) = record.split_once('\t') else {
                bail!("git ls-tree printed a line without a tab");
            };
            let fields: Vec<&str> = meta.split_whitespace().collect();
            let (Some(kind), Some(size)) = (fields.get(1), fields.get(3)) else {
                bail!("git ls-tree printed a short line");
            };
            entries.push(TreeEntry {
                name: full_path.rsplit('/').next().unwrap_or(full_path).to_owned(),
                path: full_path.to_owned(),
                kind: (*kind).to_owned(),
                size: size.parse().ok(),
            });
        }
        entries.sort_by(|a, b| (a.kind != "tree", &a.name).cmp(&(b.kind != "tree", &b.name)));
        Ok(entries)
    }

    /// The file at `path` in `oid`, as text unless it looks binary.
    ///
    /// # Errors
    ///
    /// Fails when `oid` or `path` is malformed, or the file isn't there.
    pub async fn blob(&self, repo: &RepoName, oid: &str, path: &str) -> Result<BlobView> {
        let spec = blob_spec(oid, path)?;
        self.expect_type(repo, &spec, "blob").await?;
        let size = read_limited(self.git(repo).args(["cat-file", "-s", &spec]), 64).await?;
        let size: u64 = String::from_utf8_lossy(&size.bytes).trim().parse()?;
        let Limited { bytes, truncated } =
            read_limited(self.git(repo).args(["cat-file", "blob", &spec]), TEXT_LIMIT).await?;
        let binary = bytes.iter().take(BINARY_PROBE).any(|&byte| byte == 0);
        Ok(BlobView {
            path: checked_path(path)?.to_owned(),
            size,
            binary,
            text: (!binary).then(|| String::from_utf8_lossy(&bytes).into_owned()),
            truncated,
        })
    }

    /// Streams the file at `path` in `oid`.
    ///
    /// # Errors
    ///
    /// Fails when `oid` or `path` is malformed, or the file isn't there.
    pub async fn raw(&self, repo: &RepoName, oid: &str, path: &str) -> Result<GitStream> {
        let spec = blob_spec(oid, path)?;
        self.expect_type(repo, &spec, "blob").await?;
        stream_stdout(self.git(repo).args(["cat-file", "blob", &spec]))
    }

    /// Fails unless `spec` names an object of type `kind`, such as a `tree` or a `blob`.
    async fn expect_type(&self, repo: &RepoName, spec: &str, kind: &str) -> Result<()> {
        let (commit, path) = spec.split_once(':').unwrap_or((spec, ""));
        let short = commit.get(..7).unwrap_or(commit);
        let place = if path.is_empty() {
            short.to_owned()
        } else {
            format!("{path} in {short}")
        };
        let found = read_limited(self.git(repo).args(["cat-file", "-t", spec]), 64)
            .await
            .map_err(|_| anyhow::anyhow!("{place} doesn't exist"))?;
        let found = String::from_utf8_lossy(&found.bytes).trim().to_owned();
        if found != kind {
            bail!("{place} is a {found}, not a {kind}");
        }
        Ok(())
    }

    /// Streams a gzipped tar of the tree at `oid`.
    ///
    /// # Errors
    ///
    /// Fails when `oid` is malformed or not in the mirror.
    pub async fn archive(&self, repo: &RepoName, oid: &str) -> Result<GitStream> {
        let oid = checked_oid(oid)?;
        read_limited(
            self.git(repo)
                .args(["cat-file", "-e", &format!("{oid}^{{tree}}")]),
            0,
        )
        .await?;
        stream_stdout(self.git(repo).args(["archive", "--format=tar.gz", oid]))
    }

    /// Streams a git bundle of every ref in the mirror, snapshots included, which
    /// `git clone <bundle>` or `git fetch <bundle> 'refs/snapshots/*:refs/snapshots/*'` reads.
    ///
    /// # Errors
    ///
    /// Fails when the mirror has no refs yet.
    pub async fn bundle(&self, repo: &RepoName) -> Result<GitStream> {
        let refs = read_limited(
            self.git(repo).args(["for-each-ref", "--count=1", "refs/"]),
            4096,
        )
        .await?;
        if refs.bytes.is_empty() {
            bail!("nothing is kept for {repo} yet");
        }
        stream_stdout(
            self.git(repo)
                .args(["bundle", "create", "--quiet", "-", "--all"]),
        )
    }

    /// A page of the history that reaches `oid`, skipping the newest `skip` commits. A
    /// non-empty `path` keeps only the commits that changed that file or directory.
    ///
    /// # Errors
    ///
    /// Fails when `oid` or `path` is malformed, or `oid` isn't in the mirror.
    pub async fn log(&self, repo: &RepoName, oid: &str, skip: usize, path: &str) -> Result<Log> {
        let path = checked_path(path)?;
        let mut commits = self
            .commits(repo, &[checked_oid(oid)?], skip, LOG_PAGE + 1, path)
            .await?;
        let more = commits.len() > LOG_PAGE;
        commits.truncate(LOG_PAGE);
        Ok(Log { commits, more })
    }

    /// The commits `revisions` reach, newest first, limited to those that changed `path` unless
    /// it is empty. Callers check each revision and the path first. Pathspecs are literal, so a
    /// `*` or a leading `:` in a path names a file rather than a pattern.
    async fn commits(
        &self,
        repo: &RepoName,
        revisions: &[&str],
        skip: usize,
        count: usize,
        path: &str,
    ) -> Result<Vec<Commit>> {
        let format = format!("--format=%H{FIELD}%P{FIELD}%an{FIELD}%aI{FIELD}%s{RECORD}");
        let mut command = self.git(repo);
        command
            .env("GIT_LITERAL_PATHSPECS", "1")
            .args([
                "log",
                &format,
                &format!("--skip={skip}"),
                &format!("--max-count={count}"),
            ])
            .args(revisions)
            .arg("--");
        if !path.is_empty() {
            command.arg(path);
        }
        let output = read_limited(&mut command, LISTING_LIMIT).await?;
        if output.truncated {
            bail!("the history is too large to list");
        }
        let text = String::from_utf8_lossy(&output.bytes);
        let mut commits = Vec::new();
        for record in text.split(RECORD) {
            let record = record.trim_start_matches('\n');
            if record.is_empty() {
                continue;
            }
            let fields: Vec<&str> = record.split(FIELD).collect();
            let [oid, parents, author, authored_at, subject] = fields.as_slice() else {
                bail!("git log printed a record with {} fields", fields.len());
            };
            commits.push(Commit {
                oid: (*oid).to_owned(),
                parents: parents.split_whitespace().map(str::to_owned).collect(),
                author: (*author).to_owned(),
                authored_at: (*authored_at).to_owned(),
                subject: (*subject).to_owned(),
            });
        }
        Ok(commits)
    }

    /// The changes `oid` made against its first parent, or everything it holds when it has none.
    ///
    /// # Errors
    ///
    /// Fails when `oid` is malformed or not a commit in the mirror.
    pub async fn commit(&self, repo: &RepoName, oid: &str) -> Result<Patch> {
        let oid = checked_oid(oid)?;
        let Some(commit) = self
            .commits(repo, &[oid], 0, 1, "")
            .await?
            .into_iter()
            .next()
        else {
            bail!("{oid} isn't a commit");
        };
        let mut command = self.git(repo);
        match commit.parents.first() {
            Some(parent) => command.args([
                "diff",
                "--no-color",
                "--no-ext-diff",
                "-M",
                parent,
                &commit.oid,
            ]),
            None => command.args([
                "diff-tree",
                "-p",
                "--root",
                "--no-color",
                "--no-ext-diff",
                "-M",
                &commit.oid,
            ]),
        };
        let Limited {
            bytes: patch,
            truncated,
        } = read_limited(&mut command, PATCH_LIMIT).await?;
        Ok(Patch {
            commit: Some(commit),
            diff: String::from_utf8_lossy(&patch).into_owned(),
            truncated,
        })
    }

    /// The changes from `from` to `to`, such as a branch before and after a force-push, with
    /// the commits only `from` reaches (`removed`) and only `to` reaches (`added`), each cut at a
    /// page.
    ///
    /// # Errors
    ///
    /// Fails when either id is malformed or not in the mirror.
    pub async fn compare(&self, repo: &RepoName, from: &str, to: &str) -> Result<CompareView> {
        let from = checked_oid(from)?;
        let to = checked_oid(to)?;
        let not_from = format!("^{from}");
        let not_to = format!("^{to}");
        let diff = async {
            let mut command = self.git(repo);
            command.args(["diff", "--no-color", "--no-ext-diff", "-M", from, to, "--"]);
            read_limited(&mut command, PATCH_LIMIT).await
        };
        let (patch, mut removed, mut added) = future::try_join3(
            diff,
            self.commits(repo, &[from, &not_to], 0, LOG_PAGE + 1, ""),
            self.commits(repo, &[to, &not_from], 0, LOG_PAGE + 1, ""),
        )
        .await?;
        let more = removed.len() > LOG_PAGE || added.len() > LOG_PAGE;
        removed.truncate(LOG_PAGE);
        added.truncate(LOG_PAGE);
        Ok(CompareView {
            patch: Patch {
                commit: None,
                diff: String::from_utf8_lossy(&patch.bytes).into_owned(),
                truncated: patch.truncated,
            },
            removed,
            added,
            more,
        })
    }

    /// Whether `commit` has `ancestor` in its history, or is it. Each is peeled to a commit
    /// first, as an annotated tag names one.
    ///
    /// # Errors
    ///
    /// Fails when either id is malformed, or git can't read either as a commit.
    pub async fn contains(&self, repo: &RepoName, commit: &str, ancestor: &str) -> Result<bool> {
        let commit = format!("{}^{{commit}}", checked_oid(commit)?);
        let ancestor = format!("{}^{{commit}}", checked_oid(ancestor)?);
        let mut child = self
            .git(repo)
            .args(["merge-base", "--is-ancestor", &ancestor, &commit])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let stderr = read_stderr(&mut child);
        let status = child.wait().await?;
        match status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => {
                let message = stderr.await.unwrap_or_default();
                tracing::debug!(%status, stderr = %message.trim(), "git merge-base failed");
                bail!("git couldn't compare {ancestor} with {commit} ({status})");
            }
        }
    }

    /// The commit whose id starts with `prefix`. An annotated tag's id names the commit it
    /// points to, as git's `<prefix>^{commit}` does.
    ///
    /// # Errors
    ///
    /// Fails when `prefix` isn't 4 to 40 hex digits, or git can't read the mirror.
    pub async fn resolve(&self, repo: &RepoName, prefix: &str) -> Result<Resolution> {
        let prefix = checked_prefix(prefix)?;
        let peeled = format!("{prefix}^{{commit}}");
        let found = read_limited(
            self.git(repo).args([
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &peeled,
            ]),
            128,
        )
        .await;
        if let Ok(found) = found {
            let oid = String::from_utf8_lossy(&found.bytes).trim().to_owned();
            checked_oid(&oid)?;
            return Ok(Resolution::Commit(oid));
        }
        let candidates = read_limited(
            self.git(repo)
                .args(["rev-parse", &format!("--disambiguate={prefix}")]),
            LISTING_LIMIT,
        )
        .await?;
        let count = candidates
            .bytes
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .count();
        Ok(if count > 1 || candidates.truncated {
            Resolution::Ambiguous
        } else {
            Resolution::Missing
        })
    }
}

/// `<oid>:<path>`, the name git gives the file at `path` in `oid`.
fn blob_spec(oid: &str, path: &str) -> Result<String> {
    let path = checked_path(path)?;
    if path.is_empty() {
        bail!("no file named");
    }
    Ok(format!("{}:{path}", checked_oid(oid)?))
}

/// A command's output, cut at a limit.
struct Limited {
    bytes: Vec<u8>,
    truncated: bool,
}

/// Runs `command` and returns at most `limit` bytes of its output, and whether there was more.
/// A command stopped early isn't an error; one that finishes and fails is. Its message goes to
/// the log, not the error, since it can name paths on the server.
async fn read_limited(command: &mut Command, limit: u64) -> Result<Limited> {
    use tokio::io::AsyncReadExt as _;

    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let Some(stdout) = child.stdout.take() else {
        bail!("git has no standard output");
    };
    let stderr = read_stderr(&mut child);
    let mut output = Vec::new();
    stdout
        .take(limit.saturating_add(1))
        .read_to_end(&mut output)
        .await?;
    if u64::try_from(output.len())? > limit {
        output.truncate(usize::try_from(limit)?);
        child.kill().await?;
        return Ok(Limited {
            bytes: output,
            truncated: true,
        });
    }
    let status = child.wait().await?;
    if !status.success() {
        let message = stderr.await.unwrap_or_default();
        tracing::debug!(%status, stderr = %message.trim(), "git failed");
        bail!("git couldn't read that ({status})");
    }
    Ok(Limited {
        bytes: output,
        truncated: false,
    })
}

/// Reads up to 64 KiB of `child`'s standard error in a task of its own, so a child that writes
/// a lot there can't block on it while its output is read.
fn read_stderr(child: &mut Child) -> JoinHandle<String> {
    use tokio::io::AsyncReadExt as _;

    let pipe = child.stderr.take();
    tokio::spawn(async move {
        let mut message = Vec::new();
        if let Some(pipe) = pipe
            && let Err(error) = pipe.take(64 << 10).read_to_end(&mut message).await
        {
            tracing::debug!(%error, "couldn't read git's standard error");
        }
        String::from_utf8_lossy(&message).into_owned()
    })
}

/// A download streamed from git.
pub type GitStream = BoxStream<'static, io::Result<Bytes>>;

/// Starts `command` and streams its output. When git exits with a failure, the stream ends with
/// an error instead of ending cleanly, so the client sees a broken download, not a short file.
/// Dropping the stream, as when the client goes away, kills git.
fn stream_stdout(command: &mut Command) -> Result<GitStream> {
    use futures::StreamExt as _;

    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let Some(stdout) = child.stdout.take() else {
        bail!("git has no standard output");
    };
    let stderr = read_stderr(&mut child);
    let ending = stream::once(async move {
        match child.wait().await {
            Ok(status) if status.success() => None,
            Ok(status) => {
                let message = stderr.await.unwrap_or_default();
                tracing::warn!(%status, stderr = %message.trim(), "a streamed git command failed");
                Some(Err(io::Error::other(format!("git exited with {status}"))))
            }
            Err(error) => Some(Err(error)),
        }
    })
    .filter_map(future::ready);
    Ok(ReaderStream::new(stdout).chain(ending).boxed())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_ids_must_be_hex_of_the_right_length() {
        let sha1 = "a".repeat(40);
        assert!(checked_oid(&sha1).is_ok(), "SHA-1");
        assert!(checked_oid(&"b".repeat(64)).is_ok(), "SHA-256");
        for bad in [
            "--output=/tmp/x",
            "HEAD",
            "main~1",
            &"g".repeat(40),
            &"a".repeat(39),
        ] {
            assert!(checked_oid(bad).is_err(), "{bad:?} should fail");
        }
    }

    #[test]
    fn commit_prefixes_are_4_to_40_hex_digits() {
        assert_eq!(checked_prefix("ABCD").unwrap(), "abcd", "lowercased");
        assert!(checked_prefix(&"0".repeat(40)).is_ok(), "a full id");
        for bad in [
            "abc",
            &"a".repeat(41),
            "HEAD",
            "--all",
            "abcd~1",
            "abcd^{tree}",
        ] {
            assert!(checked_prefix(bad).is_err(), "{bad:?} should fail");
        }
    }

    #[test]
    fn paths_may_not_climb_or_hold_empty_parts() {
        assert_eq!(
            checked_path("/src/main.rs/").unwrap(),
            "src/main.rs",
            "slashes trimmed"
        );
        assert_eq!(checked_path("").unwrap(), "", "the root");
        for bad in ["../etc/passwd", "src/../x", "a//b", "a/./b", "nul\0byte"] {
            assert!(checked_path(bad).is_err(), "{bad:?} should fail");
        }
    }
}
