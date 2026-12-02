//! Reads a mirrored repository for the dashboard: trees, files, history and diffs, and
//! downloads streamed straight from git.

use std::process::Stdio;

use anyhow::{Result, bail};
use serde::Serialize;
use tokio::process::{ChildStdout, Command};

use crate::git_mirror::GitMirror;
use crate::repo_name::RepoName;

/// The most of a file shown as text.
const TEXT_LIMIT: u64 = 1 << 20;

/// The most of a diff returned.
const PATCH_LIMIT: u64 = 2 << 20;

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
        let mut command = self.git(repo);
        command.args(["ls-tree", "-z", "--long", checked_oid(oid)?]);
        if !path.is_empty() {
            command.arg("--").arg(format!("{path}/"));
        }
        let output = read_limited(&mut command, u64::MAX).await?;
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
    pub async fn raw(&self, repo: &RepoName, oid: &str, path: &str) -> Result<ChildStdout> {
        let spec = blob_spec(oid, path)?;
        read_limited(self.git(repo).args(["cat-file", "-e", &spec]), 0).await?;
        spawn_stdout(self.git(repo).args(["cat-file", "blob", &spec]))
    }

    /// Streams a gzipped tar of the tree at `oid`.
    ///
    /// # Errors
    ///
    /// Fails when `oid` is malformed or not in the mirror.
    pub async fn archive(&self, repo: &RepoName, oid: &str) -> Result<ChildStdout> {
        let oid = checked_oid(oid)?;
        read_limited(
            self.git(repo)
                .args(["cat-file", "-e", &format!("{oid}^{{tree}}")]),
            0,
        )
        .await?;
        spawn_stdout(self.git(repo).args(["archive", "--format=tar.gz", oid]))
    }

    /// Streams a git bundle of every ref in the mirror, snapshots included, which
    /// `git clone <bundle>` or `git fetch <bundle> 'refs/snapshots/*:refs/snapshots/*'` reads.
    ///
    /// # Errors
    ///
    /// Fails when the mirror has no refs yet.
    pub async fn bundle(&self, repo: &RepoName) -> Result<ChildStdout> {
        let refs = read_limited(
            self.git(repo).args(["for-each-ref", "--count=1", "refs/"]),
            4096,
        )
        .await?;
        if refs.bytes.is_empty() {
            bail!("nothing is kept for {repo} yet");
        }
        spawn_stdout(
            self.git(repo)
                .args(["bundle", "create", "--quiet", "-", "--all"]),
        )
    }

    /// A page of the history that reaches `oid`, skipping the newest `skip` commits.
    ///
    /// # Errors
    ///
    /// Fails when `oid` is malformed or not in the mirror.
    pub async fn log(&self, repo: &RepoName, oid: &str, skip: usize) -> Result<Log> {
        let mut commits = self.commits(repo, oid, skip, LOG_PAGE + 1).await?;
        let more = commits.len() > LOG_PAGE;
        commits.truncate(LOG_PAGE);
        Ok(Log { commits, more })
    }

    async fn commits(
        &self,
        repo: &RepoName,
        oid: &str,
        skip: usize,
        count: usize,
    ) -> Result<Vec<Commit>> {
        let format = format!("--format=%H{FIELD}%P{FIELD}%an{FIELD}%aI{FIELD}%s{RECORD}");
        let output = read_limited(
            self.git(repo).args([
                "log",
                &format,
                &format!("--skip={skip}"),
                &format!("--max-count={count}"),
                checked_oid(oid)?,
                "--",
            ]),
            u64::MAX,
        )
        .await?;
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
        let Some(commit) = self.commits(repo, oid, 0, 1).await?.into_iter().next() else {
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

    /// The changes from `from` to `to`, such as a branch before and after a force-push.
    ///
    /// # Errors
    ///
    /// Fails when either id is malformed or not in the mirror.
    pub async fn compare(&self, repo: &RepoName, from: &str, to: &str) -> Result<Patch> {
        let Limited {
            bytes: patch,
            truncated,
        } = read_limited(
            self.git(repo).args([
                "diff",
                "--no-color",
                "--no-ext-diff",
                "-M",
                checked_oid(from)?,
                checked_oid(to)?,
                "--",
            ]),
            PATCH_LIMIT,
        )
        .await?;
        Ok(Patch {
            commit: None,
            diff: String::from_utf8_lossy(&patch).into_owned(),
            truncated,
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
/// A command stopped early isn't an error; one that finishes and fails is, with its message.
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
    let mut output = Vec::new();
    stdout
        .take(limit.saturating_add(1))
        .read_to_end(&mut output)
        .await?;
    let truncated = u64::try_from(output.len())? > limit;
    if truncated {
        output.truncate(usize::try_from(limit)?);
        child.kill().await?;
        return Ok(Limited {
            bytes: output,
            truncated: true,
        });
    }
    let mut stderr = Vec::new();
    if let Some(mut pipe) = child.stderr.take() {
        pipe.read_to_end(&mut stderr).await?;
    }
    let status = child.wait().await?;
    if !status.success() {
        bail!("git failed: {}", String::from_utf8_lossy(&stderr).trim());
    }
    Ok(Limited {
        bytes: output,
        truncated: false,
    })
}

/// Starts `command` and returns its output to stream. A task waits for it, so it doesn't stay a
/// zombie; a client that stops reading closes the pipe, which ends git.
fn spawn_stdout(command: &mut Command) -> Result<ChildStdout> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let Some(stdout) = child.stdout.take() else {
        bail!("git has no standard output");
    };
    tokio::spawn(async move {
        if let Err(error) = child.wait().await {
            tracing::warn!(%error, "a streamed git command failed");
        }
    });
    Ok(stdout)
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
