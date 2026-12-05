//! `git/`: one bare repository per GitHub repository, where every ref that changed upstream
//! is kept under `refs/snapshots/<time>/`, so history rewritten upstream stays.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::{Output, Stdio};
use std::time::Duration;

use anyhow::{Result, bail};
use base64::engine::general_purpose::STANDARD;
use futures::future::{self, Either};
use rustix::io::Errno;
use rustix::process::{self, Pid, Signal, WaitOptions};
use tokio::process::Command;
use tokio::{task, time};

use crate::database::RefChange;
use crate::git_reader;
use crate::repo_name::RepoName;
use crate::timestamp::Timestamp;

/// Where a fetch puts the upstream refs before they're compared with the last snapshot.
const INCOMING: &str = "refs/incoming/";

/// Attributes that override every `.gitattributes` in the mirrored history, so a download made
/// with `git archive` holds every file as committed: `export-ignore` would leave files out and
/// `export-subst` would rewrite them.
const MIRROR_ATTRIBUTES: &str = "* -export-ignore -export-subst\n";

/// Where the refs a snapshot changed are kept.
const SNAPSHOTS: &str = "refs/snapshots/";

/// The most commits checked for a `.gitattributes` that uses Git LFS in one sync.
const LFS_CHECK_LIMIT: usize = 256;

/// The most refs named to `git lfs fetch`; past it, it reads every ref.
const LFS_REF_LIMIT: usize = 200;

/// How long asking upstream for its refs may take. It takes a second or two, but git has no
/// setting for how long opening a connection may take, and curl's own limit is five minutes, so
/// a server that never answers held the pass that long.
const LIST_DEADLINE: Duration = Duration::from_secs(60);

/// The bare repositories under `<data>/git/github`.
#[derive(Debug, Clone)]
pub struct GitMirror {
    root: PathBuf,
    base_url: String,
    token: Option<String>,
}

/// What a sync kept.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncResult {
    /// The snapshot's name, or `None` when nothing changed upstream.
    pub snapshot: Option<String>,
    /// The refs that changed, appeared or disappeared upstream.
    pub changes: Vec<RefChange>,
    /// Whether a changed ref has a `.gitattributes` that sends files to Git LFS, so the caller
    /// owes a [`GitMirror::fetch_lfs`].
    pub uses_lfs: bool,
    /// The branch upstream's `HEAD` names, such as `refs/heads/main`, when it names one.
    pub default_branch: Option<String>,
}

/// The refs a Git LFS fetch reads.
#[derive(Debug, Clone, Copy)]
pub enum LfsRefs<'snapshot> {
    /// The refs a snapshot changed.
    Snapshot {
        /// The snapshot's name.
        name: &'snapshot str,
        /// What it changed.
        changes: &'snapshot [RefChange],
    },
    /// Every ref, which also catches up on a fetch that failed before.
    All,
}

impl GitMirror {
    /// The mirrors under `data_dir`, fetching from `base_url`, such as `https://github.com`.
    #[must_use]
    pub fn new(data_dir: &Path, base_url: &str, token: Option<String>) -> Self {
        Self {
            root: data_dir.join("git").join("github"),
            base_url: base_url.to_owned(),
            token,
        }
    }

    /// The bare repository that mirrors `repo`.
    #[must_use]
    pub fn repo_path(&self, repo: &RepoName) -> PathBuf {
        self.root
            .join(repo.owner())
            .join(format!("{}.git", repo.name()))
    }

    fn url(&self, repo: &RepoName) -> String {
        format!("{}/{}/{}.git", self.base_url, repo.owner(), repo.name())
    }

    /// A `git` command in `git_dir`, which reads no system or user git settings, never prompts,
    /// gives up on a stalled connection, and sends the token only to the git host, in the
    /// environment rather than the arguments. The maintenance git starts after a fetch runs
    /// before the fetch returns: started in the background, it would outlive its parent and
    /// stay a zombie of mirrorwatch, the container's first process, which never waits for it.
    pub(crate) fn git(&self, git_dir: &Path) -> Command {
        use base64::Engine as _;

        let mut settings = vec![
            ("http.lowSpeedLimit".to_owned(), "1000".to_owned()),
            ("http.lowSpeedTime".to_owned(), "300".to_owned()),
            ("core.quotePath".to_owned(), "false".to_owned()),
            ("maintenance.autoDetach".to_owned(), "false".to_owned()),
            ("gc.autoDetach".to_owned(), "false".to_owned()),
        ];
        if let Some(token) = &self.token {
            let credential = STANDARD.encode(format!("x-access-token:{token}"));
            settings.push((
                format!("http.{}/.extraheader", self.base_url),
                format!("Authorization: Basic {credential}"),
            ));
        }
        let mut command = Command::new("git");
        command
            .arg("--git-dir")
            .arg(git_dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("LC_ALL", "C")
            .env("GIT_CONFIG_COUNT", settings.len().to_string())
            .stdin(Stdio::null())
            .kill_on_drop(true);
        for (index, (key, value)) in settings.iter().enumerate() {
            command.env(format!("GIT_CONFIG_KEY_{index}"), key);
            command.env(format!("GIT_CONFIG_VALUE_{index}"), value);
        }
        command
    }

    /// Fetches `repo` and keeps every ref that differs from `known`, the refs the database
    /// recorded at the last snapshot. Asks upstream for its refs first, and fetches only when
    /// they changed.
    ///
    /// # Errors
    ///
    /// Fails when a git command fails, such as when the repository can't be reached.
    pub async fn sync(
        &self,
        repo: &RepoName,
        known: &BTreeMap<String, String>,
        now: Timestamp,
    ) -> Result<SyncResult> {
        use std::fmt::Write as _;

        let git_dir = self.repo_path(repo);
        self.prepare(repo, &git_dir).await?;
        let listing = run_within(
            self.git(&git_dir).args([
                "ls-remote",
                "--symref",
                "origin",
                "HEAD",
                "refs/heads/*",
                "refs/tags/*",
            ]),
            LIST_DEADLINE,
        )
        .await?;
        let default_branch = parse_default_branch(&listing);
        let listed = parse_refs(&listing)?;
        if &listed == known {
            return Ok(SyncResult {
                default_branch,
                ..SyncResult::default()
            });
        }
        self.delete_incoming(&git_dir).await?;
        run(self.git(&git_dir).args([
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--quiet",
            "origin",
            "+refs/heads/*:refs/incoming/heads/*",
            "+refs/tags/*:refs/incoming/tags/*",
        ]))
        .await?;
        let incoming = self.incoming(&git_dir).await?;
        let mut changes = diff_refs(known, &incoming);
        if changes.is_empty() {
            self.delete_incoming(&git_dir).await?;
            return Ok(SyncResult {
                default_branch,
                ..SyncResult::default()
            });
        }
        let snapshot = self.unused_snapshot_name(&git_dir, now).await?;
        let mut commands = String::new();
        for change in &changes {
            if let Some(oid) = &change.oid {
                let short = change.name.strip_prefix("refs/").unwrap_or(&change.name);
                writeln!(commands, "update {SNAPSHOTS}{snapshot}/{short} {oid}")?;
            }
        }
        for name in incoming.keys() {
            let short = name.strip_prefix("refs/").unwrap_or(name);
            writeln!(commands, "delete {INCOMING}{short}")?;
        }
        update_refs(self.git(&git_dir), &commands).await?;
        for change in &mut changes {
            if let (Some(oid), Some(previous)) = (&change.oid, known.get(&change.name)) {
                change.forced = self.forced(repo, oid, previous).await;
            }
        }
        let uses_lfs = self.uses_lfs(&git_dir, &changes).await;
        Ok(SyncResult {
            snapshot: Some(snapshot),
            changes,
            uses_lfs,
            default_branch,
        })
    }

    /// Whether `commit` has `ancestor` in its history, or is it. Each is peeled to a commit
    /// first, as an annotated tag names one.
    ///
    /// # Errors
    ///
    /// Fails when either id isn't one, or git can't read either as a commit.
    pub async fn contains(&self, repo: &RepoName, commit: &str, ancestor: &str) -> Result<bool> {
        let commit = format!("{}^{{commit}}", git_reader::checked_oid(commit)?);
        let ancestor = format!("{}^{{commit}}", git_reader::checked_oid(ancestor)?);
        let output = self
            .git(&self.repo_path(repo))
            .args(["merge-base", "--is-ancestor", &ancestor, &commit])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .await?;
        match output.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => bail!(
                "git couldn't compare {ancestor} with {commit} ({}): {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        }
    }

    /// How many commits `previous` has that `oid` lacks, counting no further than `limit`: the
    /// commits a force-push from one to the other dropped. Each is peeled to a commit first.
    ///
    /// # Errors
    ///
    /// Fails when either id isn't one, or git can't read either as a commit, as for a tag of a
    /// tree.
    pub async fn dropped_commits(
        &self,
        repo: &RepoName,
        previous: &str,
        oid: &str,
        limit: usize,
    ) -> Result<usize> {
        let previous = format!("{}^{{commit}}", git_reader::checked_oid(previous)?);
        let oid = format!("{}^{{commit}}", git_reader::checked_oid(oid)?);
        let listing = run(self.git(&self.repo_path(repo)).args([
            "rev-list",
            &format!("--max-count={limit}"),
            &previous,
            "--not",
            &oid,
        ]))
        .await?;
        Ok(listing.lines().count())
    }

    /// Whether a ref that moved from `previous` to `oid` was forced: moved to a commit that
    /// doesn't contain the one before. `None`, with a warning, when git can't tell, so a ref
    /// it can't read never fails a sync; a later pass tries again.
    pub async fn forced(&self, repo: &RepoName, oid: &str, previous: &str) -> Option<bool> {
        match self.contains(repo, oid, previous).await {
            Ok(contains) => Some(!contains),
            Err(error) => {
                tracing::warn!(
                    %repo,
                    error = format!("{error:#}"),
                    "couldn't tell whether a ref was force-pushed"
                );
                None
            }
        }
    }

    /// Creates the bare repository if it's new, and sets its remote, the settings that keep git
    /// from ever deleting what it holds, and the attributes that keep archives whole.
    async fn prepare(&self, repo: &RepoName, git_dir: &Path) -> Result<()> {
        if !git_dir.join("HEAD").is_file() {
            fs::create_dir_all(git_dir)?;
            run(self.git(git_dir).args(["init", "--bare", "--quiet"])).await?;
        }
        let info = git_dir.join("info");
        fs::create_dir_all(&info)?;
        fs::write(info.join("attributes"), MIRROR_ATTRIBUTES)?;
        let url = self.url(repo);
        for (key, value) in [
            ("remote.origin.url", url.as_str()),
            ("core.logAllRefUpdates", "false"),
            ("core.fsync", "objects,reference"),
            ("fetch.prune", "false"),
            ("fetch.pruneTags", "false"),
            ("gc.pruneExpire", "never"),
            ("gc.reflogExpire", "never"),
            ("gc.reflogExpireUnreachable", "never"),
        ] {
            run(self.git(git_dir).args(["config", key, value])).await?;
        }
        Ok(())
    }

    /// The snapshot name for `now`, with `-001`, `-002` and so on added when a snapshot already
    /// took it, as two syncs within one second would. The suffixes keep names in time order.
    async fn unused_snapshot_name(&self, git_dir: &Path, now: Timestamp) -> Result<String> {
        let base = now.snapshot_name();
        let mut name = base.clone();
        for suffix in 1..=999 {
            let taken = run(self.git(git_dir).args([
                "for-each-ref",
                "--count=1",
                "--format=%(refname)",
                &format!("{SNAPSHOTS}{name}/"),
            ]))
            .await?;
            if taken.is_empty() {
                return Ok(name);
            }
            name = format!("{base}-{suffix:03}");
        }
        bail!("a thousand snapshots already share the second {base}")
    }

    async fn incoming(&self, git_dir: &Path) -> Result<BTreeMap<String, String>> {
        let listing = run(self.git(git_dir).args([
            "for-each-ref",
            "--format=%(objectname)\t%(refname)",
            INCOMING,
        ]))
        .await?;
        let mut refs = BTreeMap::new();
        for (name, oid) in parse_refs(&listing)? {
            if let Some(short) = name.strip_prefix(INCOMING) {
                refs.insert(format!("refs/{short}"), oid);
            }
        }
        Ok(refs)
    }

    async fn delete_incoming(&self, git_dir: &Path) -> Result<()> {
        use std::fmt::Write as _;

        let mut commands = String::new();
        for name in self.incoming(git_dir).await?.keys() {
            let short = name.strip_prefix("refs/").unwrap_or(name);
            writeln!(commands, "delete {INCOMING}{short}")?;
        }
        if commands.is_empty() {
            return Ok(());
        }
        update_refs(self.git(git_dir), &commands).await
    }

    /// Fetches the Git LFS files that `refs` reach.
    ///
    /// # Errors
    ///
    /// Fails when `git lfs fetch` fails, such as when the LFS server lacks an object.
    pub async fn fetch_lfs(&self, repo: &RepoName, refs: LfsRefs<'_>) -> Result<()> {
        let git_dir = self.repo_path(repo);
        let mut command = self.git(&git_dir);
        command.args(["lfs", "fetch", "--all", "origin"]);
        if let LfsRefs::Snapshot { name, changes } = refs
            && changes.len() <= LFS_REF_LIMIT
        {
            for change in changes {
                if change.oid.is_some() {
                    let short = change.name.strip_prefix("refs/").unwrap_or(&change.name);
                    command.arg(format!("{SNAPSHOTS}{name}/{short}"));
                }
            }
        }
        run(&mut command).await?;
        Ok(())
    }

    /// Whether a changed ref has a `.gitattributes` that sends files to Git LFS. When git can't
    /// tell, such as for a tag of a blob, or when more commits changed than one `git grep` takes,
    /// as on a first sync of a repository with thousands of tags, it assumes so: an LFS fetch
    /// that finds nothing costs time, while one skipped would lose files.
    async fn uses_lfs(&self, git_dir: &Path, changes: &[RefChange]) -> bool {
        let mut commits: Vec<&str> = Vec::new();
        let mut seen = BTreeSet::new();
        for change in changes {
            if let Some(oid) = change.oid.as_deref()
                && seen.insert(oid)
            {
                commits.push(oid);
            }
        }
        if commits.is_empty() {
            return false;
        }
        if commits.len() > LFS_CHECK_LIMIT {
            return true;
        }
        let mut command = self.git(git_dir);
        command.args(["grep", "--quiet", "-I", "-e", "filter=lfs"]);
        command.args(&commits);
        command.args(["--", ":(glob)**/.gitattributes"]);
        match command.output().await {
            Ok(output) => output.status.code() != Some(1),
            Err(error) => {
                tracing::warn!(%error, "couldn't run git grep; fetching LFS files anyway");
                true
            }
        }
    }
}

/// Runs `command` and returns its standard output.
async fn run(command: &mut Command) -> Result<String> {
    let output = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await?;
    stdout_of(output)
}

/// Runs `command` as [`run`] does, but gives up after `deadline`.
async fn run_within(command: &mut Command, deadline: Duration) -> Result<String> {
    match run_until(command, time::sleep(deadline)).await? {
        Some(stdout) => Ok(stdout),
        None => bail!(
            "git got no answer within {} s, so the server may be unreachable",
            deadline.as_secs()
        ),
    }
}

/// Runs `command` as [`run`] does, unless `give_up` completes first. Then it kills git and every
/// process under it and returns `None`. Git doesn't wait for the helpers it started once it's
/// killed, so each is handed to mirrorwatch, the container's first process; they are waited for
/// here, parents first, since each process is handed over when its parent exits.
async fn run_until(
    command: &mut Command,
    give_up: impl Future<Output = ()>,
) -> Result<Option<String>> {
    let child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let id = child.id();
    let mut finished = pin!(child.wait_with_output());
    let give_up = pin!(give_up);
    if let Either::Left((output, _)) = future::select(finished.as_mut(), give_up).await {
        return stdout_of(output?).map(Some);
    }
    let tree = id.map_or_default(process_tree);
    if tree.len() == 1 {
        tracing::warn!("/proc lists no process under git, so only git itself is killed");
    }
    for &member in &tree {
        kill(member);
    }
    let waited = finished.await;
    let helpers: Vec<u32> = tree.into_iter().skip(1).collect();
    task::spawn_blocking(move || reap(&helpers)).await?;
    waited?;
    Ok(None)
}

/// The standard output of git's `output`, or an error with its standard error when it failed.
fn stdout_of(output: Output) -> Result<String> {
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("git failed ({}): {}", output.status, stderr.trim());
    }
    Ok(String::from_utf8(output.stdout)?)
}

/// `root` and every process under it, each after its parent.
fn process_tree(root: u32) -> Vec<u32> {
    let mut tree = vec![root];
    let mut next = 0;
    while let Some(&id) = tree.get(next) {
        tree.extend(children(id));
        next += 1;
    }
    tree
}

/// Sends `SIGKILL` to `id`, which may already have exited.
fn kill(id: u32) {
    let Some(pid) = i32::try_from(id).ok().and_then(Pid::from_raw) else {
        return;
    };
    if let Err(error) = process::kill_process(pid, Signal::KILL)
        && error != Errno::SRCH
    {
        tracing::warn!(%error, process = id, "couldn't kill a git process");
    }
}

/// Waits for each of `ids` in turn that has become this process's child. One that hasn't, since
/// this process isn't the first in its namespace or a subreaper, is left to whoever adopted it.
fn reap(ids: &[u32]) {
    for &id in ids {
        let Some(pid) = i32::try_from(id).ok().and_then(Pid::from_raw) else {
            continue;
        };
        if let Err(error) = process::waitpid(Some(pid), WaitOptions::empty())
            && error != Errno::CHILD
        {
            tracing::warn!(%error, process = id, "couldn't wait for a killed git process");
        }
    }
}

/// The processes `id` started that haven't been waited for, from `/proc`. Empty when it has
/// exited.
fn children(id: u32) -> Vec<u32> {
    let Ok(tasks) = fs::read_dir(format!("/proc/{id}/task")) else {
        return Vec::new();
    };
    tasks
        .flatten()
        .filter_map(|task| fs::read_to_string(task.path().join("children")).ok())
        .flat_map(|list| {
            list.split_whitespace()
                .filter_map(|child| child.parse().ok())
                .collect::<Vec<u32>>()
        })
        .collect()
}

/// Feeds `commands` to `git update-ref --stdin`, which applies them all or none.
async fn update_refs(mut command: Command, commands: &str) -> Result<()> {
    use tokio::io::AsyncWriteExt as _;

    let mut child = command
        .args(["update-ref", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let Some(mut stdin) = child.stdin.take() else {
        bail!("git update-ref has no standard input");
    };
    stdin.write_all(commands.as_bytes()).await?;
    drop(stdin);
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        bail!(
            "git update-ref failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

/// The branch the `ref: <branch>\tHEAD` line of `ls-remote --symref` names.
fn parse_default_branch(listing: &str) -> Option<String> {
    listing.lines().find_map(|line| {
        let (target, name) = line.strip_prefix("ref: ")?.split_once('\t')?;
        (name == "HEAD" && target.starts_with("refs/heads/")).then(|| target.to_owned())
    })
}

/// Reads `<oid>\t<ref>` lines, as `ls-remote` and `for-each-ref` print them, into a map by
/// ref. `HEAD`, the `ref:` line `--symref` adds, and the peeled `^{}` lines `ls-remote` adds
/// for annotated tags are left out.
fn parse_refs(listing: &str) -> Result<BTreeMap<String, String>> {
    let mut refs = BTreeMap::new();
    let lines = listing
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with("ref: "));
    for line in lines {
        let Some((oid, name)) = line.split_once('\t') else {
            bail!("git printed a ref line without a tab: {line:?}");
        };
        if name.ends_with("^{}") || name == "HEAD" {
            continue;
        }
        if oid.is_empty() || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            bail!("git printed a ref line without an object id: {line:?}");
        }
        refs.insert(name.to_owned(), oid.to_owned());
    }
    Ok(refs)
}

/// The refs in `now` that are new or point elsewhere than in `before`, and the refs in `before`
/// that `now` lacks, in ref order.
fn diff_refs(before: &BTreeMap<String, String>, now: &BTreeMap<String, String>) -> Vec<RefChange> {
    let mut changes = Vec::new();
    for (name, oid) in now {
        if before.get(name) != Some(oid) {
            changes.push(RefChange {
                name: name.clone(),
                oid: Some(oid.clone()),
                forced: (!before.contains_key(name)).then_some(false),
            });
        }
    }
    for name in before.keys() {
        if !now.contains_key(name) {
            changes.push(RefChange {
                name: name.clone(),
                oid: None,
                forced: Some(false),
            });
        }
    }
    changes.sort_by(|a, b| a.name.cmp(&b.name));
    changes
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::thread;

    use tokio::runtime::Builder;
    use tokio::sync::oneshot;

    use super::*;

    const MAIN: &str = "1111111111111111111111111111111111111111";
    const TAG: &str = "2222222222222222222222222222222222222222";
    const PEELED: &str = "3333333333333333333333333333333333333333";

    #[test]
    fn ls_remote_output_parses_without_peeled_tags() {
        let listing =
            format!("{MAIN}\trefs/heads/main\n{TAG}\trefs/tags/v1\n{PEELED}\trefs/tags/v1^{{}}\n");
        let refs = parse_refs(&listing).unwrap();
        assert_eq!(refs.len(), 2, "the peeled line isn't a ref: {refs:?}");
        assert_eq!(refs["refs/tags/v1"], TAG, "the tag keeps its own object");
    }

    #[test]
    fn the_default_branch_comes_from_the_symref_line() {
        let listing =
            format!("ref: refs/heads/trunk\tHEAD\n{MAIN}\tHEAD\n{MAIN}\trefs/heads/trunk\n");
        assert_eq!(
            parse_default_branch(&listing).as_deref(),
            Some("refs/heads/trunk"),
            "the symref"
        );
        let refs = parse_refs(&listing).unwrap();
        assert_eq!(
            refs.keys().collect::<Vec<_>>(),
            ["refs/heads/trunk"],
            "HEAD isn't a ref to keep"
        );
        assert_eq!(
            parse_default_branch(&format!("{MAIN}\trefs/heads/x\n")),
            None,
            "no symref line"
        );
    }

    #[test]
    fn malformed_lines_fail() {
        assert!(parse_refs("no tab here").is_err(), "a line without a tab");
        assert!(
            parse_refs("zz\trefs/heads/main").is_err(),
            "a non-hex object id"
        );
    }

    #[test]
    fn diff_finds_moved_new_and_deleted_refs() {
        let before = BTreeMap::from([
            ("refs/heads/main".to_owned(), MAIN.to_owned()),
            ("refs/heads/old".to_owned(), MAIN.to_owned()),
            ("refs/tags/v1".to_owned(), TAG.to_owned()),
        ]);
        let now = BTreeMap::from([
            ("refs/heads/main".to_owned(), PEELED.to_owned()),
            ("refs/heads/new".to_owned(), MAIN.to_owned()),
            ("refs/tags/v1".to_owned(), TAG.to_owned()),
        ]);
        let changes = diff_refs(&before, &now);
        let expected = [
            RefChange {
                name: "refs/heads/main".to_owned(),
                oid: Some(PEELED.to_owned()),
                forced: None,
            },
            RefChange {
                name: "refs/heads/new".to_owned(),
                oid: Some(MAIN.to_owned()),
                forced: Some(false),
            },
            RefChange {
                name: "refs/heads/old".to_owned(),
                oid: None,
                forced: Some(false),
            },
        ];
        assert_eq!(
            changes, expected,
            "moved, new and deleted, in ref order; unchanged left out; only a move left for git \
             to judge"
        );
    }

    /// The server accepts the connection and never answers, and the check gives up as it
    /// accepts, when git's helper that waits for the answer is running.
    #[test]
    fn a_server_that_never_answers_is_given_up_on_without_leaving_a_process() {
        let server = TcpListener::bind("127.0.0.1:0").expect("a local port");
        let address = server.local_addr().expect("its address");
        let (accepted, connected) = oneshot::channel();
        thread::spawn(move || {
            let _never_answered = server.accept().expect("git connects");
            accepted
                .send(())
                .expect("the test waits for the connection");
            loop {
                thread::park();
            }
        });
        let data = tempfile::tempdir().expect("a data directory");
        let mirror = GitMirror::new(data.path(), &format!("http://{address}"), None);
        let git_dir = data.path().join("probe.git");
        fs::create_dir_all(&git_dir).expect("the repository directory");
        process::set_child_subreaper(Some(process::getpid()))
            .expect("the test adopts orphans, as the container's first process does");
        let ran = Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(async {
                run(mirror.git(&git_dir).args(["init", "--bare", "--quiet"]))
                    .await
                    .expect("git init");
                let url = format!("http://{address}/example-org/tool.git");
                run_until(mirror.git(&git_dir).args(["ls-remote", &url]), async {
                    drop(connected.await);
                })
                .await
                .expect("git was stopped, not failed")
            });
        assert_eq!(ran, None, "the check gave up, as the server never answers");
        let me = u32::try_from(process::getpid().as_raw_pid()).expect("a positive id");
        assert_eq!(
            children(me),
            Vec::<u32>::new(),
            "every git process was waited for"
        );
    }
}
