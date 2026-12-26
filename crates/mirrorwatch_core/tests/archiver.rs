//! Passes over a watchlist against real git repositories on disk and a stand-in for the GitHub
//! and Hugging Face APIs and a Discord webhook, served on 127.0.0.1. The stand-in's responses
//! copy the shapes the public APIs return; every name and value in them is made up.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::future::{Future, IntoFuture as _};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as UrlPath, RawQuery, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Router, routing};
use flate2::read::GzDecoder;
use futures::future::{self, Either};
use mirrorwatch_core::alert_card::AlertCard;
use mirrorwatch_core::archiver::Archiver;
use mirrorwatch_core::availability::Availability;
use mirrorwatch_core::blob_store::{self, BlobStore, StoredFile};
use mirrorwatch_core::check_requests::CheckRequests;
use mirrorwatch_core::cloud_store::CurrentCloud;
use mirrorwatch_core::config::Config;
use mirrorwatch_core::database::Database;
use mirrorwatch_core::discord_webhook::{Delivery, DiscordWebhook};
use mirrorwatch_core::secrets::Secrets;
use mirrorwatch_core::sha256_digest::Sha256Digest;
use mirrorwatch_core::timestamp::Timestamp;
use mirrorwatch_core::web_api::{self, WebOptions};
use mirrorwatch_core::{disk_space, service};
use reqwest::Client;
use rustix::process;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{AssertSqlSafe, SqlitePool};
use tar::Archive;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::runtime::Builder;
use tokio::sync::{Barrier, Notify};
use tokio::time;

/// One canned answer: a status, a JSON body, an `ETag` that makes a matching `If-None-Match`
/// answer 304, and the Hub's `X-Error-Message`.
#[derive(Debug, Clone)]
struct Reply {
    status: u16,
    body: Value,
    etag: Option<String>,
    error_message: Option<String>,
}

impl Reply {
    fn ok(body: Value) -> Self {
        Self::status(200, body)
    }

    fn status(status: u16, body: Value) -> Self {
        Self {
            status,
            body,
            etag: None,
            error_message: None,
        }
    }
}

/// What the stand-in serves, and what it was asked for.
#[derive(Debug, Default)]
struct Fake {
    repos: HashMap<String, Reply>,
    releases: HashMap<String, Reply>,
    assets: HashMap<String, Vec<u8>>,
    asset_downloads: u32,
    models: HashMap<String, Reply>,
    files: HashMap<String, Vec<u8>>,
    file_downloads: HashMap<String, u32>,
    /// The text of each message Discord accepted, as [`card_text`] reads it.
    discord: Vec<String>,
    /// Every message posted to the webhook, accepted or not.
    posts: Vec<Posted>,
    /// Answers for the next posts, in order; once they run out, each post is accepted.
    discord_replies: Vec<Reply>,
    rejects_tokens: bool,
    repo_requests: u32,
    model_requests: u32,
    /// When set, each repository request waits until as many as the barrier counts are in
    /// flight at once, and `repo_requests_alone` counts those that never saw the others.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "every request handler waits on the same barrier"
        )
    )]
    repo_barrier: Option<Arc<Barrier>>,
    repo_requests_alone: u32,
    /// When set, a releases request meets the test here twice, so the test can look around while a
    /// check is under way.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the request handler and the test wait on the same barrier"
        )
    )]
    releases_barrier: Option<Arc<Barrier>>,
}

#[derive(Debug, Clone)]
struct Shared(
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "axum hands each handler its own clone of the state"
        )
    )]
    Arc<Mutex<Fake>>,
);

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Fake> {
        self.0
            .lock()
            .expect("no handler panics while holding the lock")
    }
}

/// The `owner/name` of a repository route.
#[derive(Debug, serde::Deserialize)]
struct RepoPath {
    owner: String,
    name: String,
}

/// A model file's route.
#[derive(Debug, serde::Deserialize)]
struct FilePath {
    owner: String,
    name: String,
    revision: String,
    path: String,
}

fn reply(reply: Option<Reply>, headers: &HeaderMap) -> Response {
    let Some(reply) = reply else {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(json!({"message": "Not Found"})),
        )
            .into_response();
    };
    let sent = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok());
    if let Some(etag) = &reply.etag
        && sent == Some(etag.as_str())
    {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    let status = StatusCode::from_u16(reply.status).expect("a valid status");
    let mut response = (status, axum::Json(reply.body)).into_response();
    if let Some(etag) = reply.etag {
        response
            .headers_mut()
            .insert(header::ETAG, etag.parse().expect("a valid ETag"));
    }
    if let Some(message) = reply.error_message {
        let value: HeaderValue = message.parse().expect("a valid header");
        response.headers_mut().insert("x-error-message", value);
    }
    response
}

async fn repo(
    State(fake): State<Shared>,
    UrlPath(RepoPath { owner, name }): UrlPath<RepoPath>,
    headers: HeaderMap,
) -> Response {
    let (found, barrier) = {
        let mut fake = fake.lock();
        fake.repo_requests += 1;
        let found = fake.repos.get(&format!("{owner}/{name}")).cloned();
        (found, fake.repo_barrier.clone())
    };
    if let Some(barrier) = barrier
        && time::timeout(OVERLAP_WAIT, barrier.wait()).await.is_err()
    {
        fake.lock().repo_requests_alone += 1;
    }
    reply(found, &headers)
}

/// How long a repository request waits for the others its barrier counts. Requests checked at
/// once meet at once; the wait only bounds a run where they never come, which fails.
const OVERLAP_WAIT: Duration = Duration::from_secs(10);

async fn releases(
    State(fake): State<Shared>,
    UrlPath(RepoPath { owner, name }): UrlPath<RepoPath>,
    headers: HeaderMap,
) -> Response {
    let (found, barrier) = {
        let fake = fake.lock();
        let found = fake.releases.get(&format!("{owner}/{name}")).cloned();
        (found, fake.releases_barrier.clone())
    };
    if let Some(barrier) = barrier {
        barrier.wait().await;
        barrier.wait().await;
    }
    reply(
        Some(found.unwrap_or_else(|| Reply::ok(json!([])))),
        &headers,
    )
}

async fn asset(State(fake): State<Shared>, UrlPath(name): UrlPath<String>) -> Response {
    let mut fake = fake.lock();
    fake.asset_downloads += 1;
    match fake.assets.get(&name) {
        Some(bytes) => bytes.clone().into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn model(
    State(fake): State<Shared>,
    UrlPath(RepoPath { owner, name }): UrlPath<RepoPath>,
    headers: HeaderMap,
) -> Response {
    let (found, rejects_tokens) = {
        let mut fake = fake.lock();
        fake.model_requests += 1;
        (
            fake.models.get(&format!("{owner}/{name}")).cloned(),
            fake.rejects_tokens,
        )
    };
    let refused = rejects_tokens && headers.contains_key(header::AUTHORIZATION);
    match found {
        Some(found) if !refused => reply(Some(found), &headers),
        _ => (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({"error": "Invalid username or password."})),
        )
            .into_response(),
    }
}

async fn model_file(
    State(fake): State<Shared>,
    UrlPath(FilePath {
        owner,
        name,
        revision,
        path,
    }): UrlPath<FilePath>,
) -> Response {
    let key = format!("{owner}/{name}/{revision}/{path}");
    let mut fake = fake.lock();
    *fake.file_downloads.entry(path).or_default() += 1;
    match fake.files.get(&key) {
        Some(bytes) => bytes.clone().into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// A message posted to the stand-in Discord: its JSON body and its query string.
#[derive(Debug, Clone)]
struct Posted {
    body: Value,
    query: String,
}

async fn discord(State(fake): State<Shared>, RawQuery(query): RawQuery, body: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).expect("the webhook gets JSON");
    let mut fake = fake.lock();
    fake.posts.push(Posted {
        body: body.clone(),
        query: query.unwrap_or_default(),
    });
    if !fake.discord_replies.is_empty() {
        let answer = fake.discord_replies.remove(0);
        return reply(Some(answer), &HeaderMap::new());
    }
    fake.discord.push(card_text(&body));
    axum::Json(json!({"id": "1"})).into_response()
}

/// Every text a message shows, one per line: its `content`, then each text display of its
/// components, in order.
fn card_text(body: &Value) -> String {
    let mut lines = Vec::new();
    if let Some(content) = body["content"].as_str() {
        lines.push(content.to_owned());
    }
    collect_text(&body["components"], &mut lines);
    lines.join("\n")
}

fn collect_text(components: &Value, lines: &mut Vec<String>) {
    for component in components.as_array().into_iter().flatten() {
        if component["type"] == 10
            && let Some(content) = component["content"].as_str()
        {
            lines.push(content.to_owned());
        }
        collect_text(&component["components"], lines);
    }
}

/// A running dashboard and the configuration file it edits.
struct Dashboard {
    address: SocketAddr,
    config_path: PathBuf,
}

/// The stand-in server, a scratch directory, and the archiver's settings.
struct Harness {
    fake: Shared,
    address: SocketAddr,
    dir: TempDir,
}

impl Harness {
    async fn start() -> Self {
        let fake = Shared(Arc::default());
        let router = Router::new()
            .route("/api/repos/{owner}/{name}", routing::get(repo))
            .route("/api/repos/{owner}/{name}/releases", routing::get(releases))
            .route("/assets/{name}", routing::get(asset))
            .route("/hf/api/models/{owner}/{name}", routing::get(model))
            .route(
                "/hf/{owner}/{name}/resolve/{revision}/{*path}",
                routing::get(model_file),
            )
            .route("/discord", routing::post(discord))
            .with_state(fake.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let address = listener.local_addr().expect("the bound address");
        tokio::spawn(axum::serve(listener, router).into_future());
        let dir = TempDir::new().expect("a scratch directory");
        Self { fake, address, dir }
    }

    fn upstream(&self) -> PathBuf {
        self.dir.path().join("upstream")
    }

    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    fn config(&self, watchlist: &str) -> Config {
        Config::parse(&self.config_text(watchlist)).expect("the test configuration parses")
    }

    fn config_text(&self, watchlist: &str) -> String {
        format!(
            "data_dir = \"{data}\"\nmin_free_gb = 0\nreserve_gb = 0\nzstd_level = 3\n\
             [endpoints]\ngithub_api = \"http://{address}/api\"\n\
             github_git = \"file://{upstream}\"\nhuggingface = \"http://{address}/hf\"\n\
             {watchlist}",
            data = self.data().display(),
            address = self.address,
            upstream = self.upstream().display(),
        )
    }

    /// Serves the dashboard over the harness's data, with its configuration in a file the
    /// dashboard can edit.
    async fn dashboard(&self, watchlist: &str, web_dir: Option<PathBuf>) -> Dashboard {
        self.dashboard_with(
            watchlist,
            web_dir,
            Arc::default(),
            Arc::default(),
            Secrets::default(),
        )
        .await
    }

    /// The dashboard, notifying `wake` and sending check requests to `checks`, as a pass loop
    /// that shares them would see.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the dashboard and a test's pass loop share the same wake and requests"
        )
    )]
    async fn dashboard_with(
        &self,
        watchlist: &str,
        web_dir: Option<PathBuf>,
        wake: Arc<Notify>,
        checks: Arc<CheckRequests>,
        secrets: Secrets,
    ) -> Dashboard {
        let config_dir = self.dir.path().join("config");
        fs::create_dir_all(&config_dir).expect("the config directory");
        let config_path = config_dir.join("mirrorwatch.toml");
        fs::write(&config_path, self.config_text(watchlist)).expect("the config file");
        let config = self.config(watchlist);
        fs::create_dir_all(&config.data_dir).expect("the data directory");
        let database = Database::open(&config.data_dir.join("mirrorwatch.db"))
            .await
            .expect("the database opens");
        let options = WebOptions {
            config_path: config_path.clone(),
            config,
            web_dir,
            allowed_hosts: Vec::new(),
            wake,
            checks,
            secrets,
            cloud: Arc::new(CurrentCloud::default()),
            storage_wake: Arc::new(Notify::new()),
        };
        let router = web_api::router(&database, options).expect("the router builds");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let address = listener.local_addr().expect("the bound address");
        tokio::spawn(axum::serve(listener, router).into_future());
        Dashboard {
            address,
            config_path,
        }
    }

    async fn pass(&self, watchlist: &str) -> Database {
        self.pass_with(watchlist, None).await
    }

    async fn pass_with(&self, watchlist: &str, huggingface_token: Option<&str>) -> Database {
        self.pass_checking(watchlist, huggingface_token, &CheckRequests::new())
            .await
    }

    /// A pass that answers the requests in `checks` for the items it checks.
    async fn pass_checking(
        &self,
        watchlist: &str,
        huggingface_token: Option<&str>,
        checks: &CheckRequests,
    ) -> Database {
        self.pass_over(self.config(watchlist), huggingface_token, checks)
            .await
    }

    /// A pass that checks `count` items at once.
    async fn pass_in_parallel(&self, watchlist: &str, count: usize) -> Database {
        let mut config = self.config(watchlist);
        config.parallel_checks = count;
        self.pass_over(config, None, &CheckRequests::new()).await
    }

    async fn pass_over(
        &self,
        config: Config,
        huggingface_token: Option<&str>,
        checks: &CheckRequests,
    ) -> Database {
        fs::create_dir_all(&config.data_dir).expect("the data directory");
        let database = Database::open(&config.data_dir.join("mirrorwatch.db"))
            .await
            .expect("the database opens");
        let secrets = Secrets {
            discord_webhook_url: Some(format!("http://{}/discord?thread_id=7", self.address)),
            huggingface_token: huggingface_token.map(str::to_owned),
            ..Secrets::default()
        };
        let archiver =
            Archiver::try_new(config, &secrets, database.clone()).expect("the archiver builds");
        archiver.run_pass(checks).await.expect("the pass runs");
        database
    }

    fn fake(&self) -> MutexGuard<'_, Fake> {
        self.fake.lock()
    }

    fn mirror(&self, repo: &str) -> PathBuf {
        self.data()
            .join("git")
            .join("github")
            .join(format!("{repo}.git"))
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(future)
}

/// Runs git with no user or system settings, so a developer's signing or hooks can't interfere,
/// and returns its trimmed output.
fn git(dir: &Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(arguments)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {arguments:?} failed: {output:?}"
    );
    String::from_utf8(output.stdout)
        .expect("git prints UTF-8")
        .trim()
        .to_owned()
}

/// Creates the upstream bare repository `owner/name` and a working copy that pushes to it.
fn upstream_repo(harness: &Harness, repo: &str) -> PathBuf {
    let bare = harness.upstream().join(format!("{repo}.git"));
    fs::create_dir_all(&bare).expect("the upstream directory");
    git(&bare, &["init", "--bare", "--quiet"]);
    let work = harness.dir.path().join("work").join(repo);
    fs::create_dir_all(&work).expect("the working directory");
    git(&work, &["init", "--quiet"]);
    git(
        &work,
        &[
            "remote",
            "add",
            "origin",
            bare.to_str().expect("a UTF-8 path"),
        ],
    );
    work
}

fn commit(work: &Path, file: &str, content: &str) -> String {
    fs::write(work.join(file), content).expect("the file is written");
    git(work, &["add", file]);
    git(work, &["commit", "--quiet", "-m", content]);
    git(work, &["rev-parse", "HEAD"])
}

fn snapshots(mirror: &Path) -> Vec<String> {
    let listing = git(
        mirror,
        &["for-each-ref", "--format=%(refname)", "refs/snapshots/"],
    );
    listing.lines().map(str::to_owned).collect()
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut text = String::new();
    for byte in bytes {
        write!(text, "{byte:02x}").expect("writing to a String");
    }
    text
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn available(repo: &str) -> Reply {
    Reply::ok(json!({"full_name": repo}))
}

const REPO_LIST: &str = "[[github]]\nrepo = \"example-org/tool\"\nreleases = false\n";

#[test]
fn a_force_push_keeps_the_history_it_replaced() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let first = commit(&work, "a.txt", "first version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;

        git(&work, &["checkout", "--quiet", "--orphan", "rewritten"]);
        let replacement = commit(&work, "a.txt", "history rewritten");
        git(
            &work,
            &["push", "--quiet", "--force", "origin", "rewritten:main"],
        );
        let database = harness.pass(REPO_LIST).await;

        let mirror = harness.mirror("example-org/tool");
        git(&mirror, &["cat-file", "-e", &format!("{first}^{{commit}}")]);
        git(
            &mirror,
            &["cat-file", "-e", &format!("{replacement}^{{commit}}")],
        );
        assert_eq!(
            snapshots(&mirror).len(),
            2,
            "one snapshot per pass that saw a change"
        );
        let refs = database
            .current_refs("github:example-org/tool")
            .await
            .expect("the refs");
        assert_eq!(
            refs["refs/heads/main"], replacement,
            "the database follows upstream"
        );

        harness.pass(REPO_LIST).await;
        assert_eq!(
            snapshots(&mirror).len(),
            2,
            "an unchanged upstream adds no snapshot"
        );
    });
}

/// The processes whose parent is this one, as `<pid> <name>`. Once every command the archiver
/// ran has been waited for, any left is one it never waits for, which in the container, where
/// mirrorwatch is the first process, stays a zombie for good.
fn children_of_this_process() -> Vec<String> {
    let me = process::getpid().as_raw_pid().to_string();
    let mut children = Vec::new();
    for entry in fs::read_dir("/proc")
        .expect("/proc lists processes")
        .flatten()
    {
        let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some((head, tail)) = stat.rsplit_once(") ") else {
            continue;
        };
        let parent = tail.split(' ').nth(1);
        if parent == Some(me.as_str()) {
            children.push(head.replacen(" (", " ", 1));
        }
    }
    children
}

#[test]
fn a_fetch_leaves_no_process_behind() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        process::set_child_subreaper(Some(process::getpid())).expect(
            "the test adopts orphans from here on, as the container's first process does, after \
             the setup's own git commands left theirs to the system",
        );
        harness.pass(REPO_LIST).await;
        assert_eq!(
            snapshots(&harness.mirror("example-org/tool")).len(),
            1,
            "the pass fetched"
        );
        assert_eq!(
            children_of_this_process(),
            Vec::<String>::new(),
            "git's background maintenance after a fetch must not outlive the fetch"
        );
    });
}

#[test]
fn items_checked_at_once_are_each_kept_and_alert_once() {
    use std::fmt::Write as _;

    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repo_barrier = Some(Arc::new(Barrier::new(4)));
        let mut watchlist = String::new();
        for index in 0..8 {
            let repo = format!("example-org/tool-{index}");
            if index % 2 == 0 {
                harness.fake().repos.insert(repo.clone(), available(&repo));
                let work = upstream_repo(&harness, &repo);
                commit(&work, "a.txt", &format!("version {index}"));
                git(&work, &["push", "--quiet", "origin", "main"]);
            } else {
                let blocked = json!({"message": "Repository access blocked"});
                harness
                    .fake()
                    .repos
                    .insert(repo.clone(), Reply::status(451, blocked));
            }
            writeln!(watchlist, "[[github]]\nrepo = \"{repo}\"\nreleases = false")
                .expect("a string takes text");
        }
        let database = harness.pass_in_parallel(&watchlist, 4).await;

        assert_eq!(
            harness.fake().repo_requests_alone,
            0,
            "four repositories were asked about at once, twice over"
        );
        let sent = harness.fake().discord.clone();
        assert_eq!(
            sent.len(),
            4,
            "one alert per takedown, none sent twice: {sent:?}"
        );
        for index in 0..8 {
            let key = format!("github:example-org/tool-{index}");
            let state = database.item_state(&key).await.expect("the item");
            let (expected, snapshots_kept) = if index % 2 == 0 {
                (Availability::Available, 1)
            } else {
                (Availability::TakenDown, 0)
            };
            assert_eq!(state.availability, expected, "{key}");
            assert_eq!(state.consecutive_failures, 0, "{key} didn't fail");
            let mirror = harness.mirror(&format!("example-org/tool-{index}"));
            let kept = if mirror.is_dir() {
                snapshots(&mirror).len()
            } else {
                0
            };
            assert_eq!(kept, snapshots_kept, "{key}'s snapshots");
        }
    });
}

#[test]
fn a_deleted_branch_is_recorded_and_its_commits_kept() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "main work");
        git(&work, &["push", "--quiet", "origin", "main"]);
        git(&work, &["checkout", "--quiet", "-b", "feature"]);
        let feature = commit(&work, "b.txt", "feature work");
        git(&work, &["push", "--quiet", "origin", "feature"]);
        harness.pass(REPO_LIST).await;

        git(&work, &["push", "--quiet", "origin", "--delete", "feature"]);
        let database = harness.pass(REPO_LIST).await;

        let refs = database
            .current_refs("github:example-org/tool")
            .await
            .expect("the refs");
        assert!(
            !refs.contains_key("refs/heads/feature"),
            "the branch is gone upstream: {refs:?}"
        );
        git(
            &harness.mirror("example-org/tool"),
            &["cat-file", "-e", &format!("{feature}^{{commit}}")],
        );
    });
}

#[test]
fn a_takedown_alerts_once_with_its_notice() {
    block_on(async {
        let harness = Harness::start().await;
        let notice = "https://github.com/github/dmca/blob/master/2026/12/2026-12-01-example.md";
        let blocked = json!({
            "message": "Repository access blocked",
            "block": {"reason": "dmca", "created_at": "2026-12-01T18:46:46Z", "html_url": notice}
        });
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), Reply::status(451, blocked));
        let database = harness.pass(REPO_LIST).await;
        harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(
            sent.len(),
            1,
            "a takedown alerts once, not every pass: {sent:?}"
        );
        assert!(
            sent[0].contains(notice),
            "the alert links the notice: {}",
            sent[0]
        );
        assert!(
            sent[0].contains("Reason: dmca."),
            "the alert gives the reason: {}",
            sent[0]
        );
        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::TakenDown,
            "recorded as taken down"
        );
        assert_eq!(
            state.consecutive_failures, 0,
            "a takedown isn't a failed check"
        );
    });
}

#[test]
fn a_repository_that_disappears_and_returns_alerts_both_times() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        assert!(
            harness.fake().discord.is_empty(),
            "an item that's up doesn't alert"
        );

        harness.fake().repos.remove("example-org/tool");
        harness.pass(REPO_LIST).await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 2, "gone, then back: {sent:?}");
        assert!(
            sent[0].contains("is gone"),
            "the first says it's gone: {}",
            sent[0]
        );
        assert!(
            sent[1].contains("available again"),
            "the second says it's back: {}",
            sent[1]
        );
    });
}

#[test]
fn release_files_are_verified_and_kept_once() {
    block_on(async {
        let harness = Harness::start().await;
        let content = b"release file content, repeated so zstd can shrink it. ".repeat(200);
        let digest = sha256_hex(&content);
        let address = harness.address;
        let page = json!([{
            "id": 7,
            "tag_name": "v1.0.0",
            "name": "Version 1",
            "body": "Notes",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-11-30T12:00:00Z",
            "assets": [{
                "id": 70,
                "name": "tool.txt",
                "size": content.len(),
                "state": "uploaded",
                "digest": format!("sha256:{digest}"),
                "browser_download_url": format!("http://{address}/assets/tool.txt")
            }]
        }]);
        {
            let mut fake = harness.fake();
            fake.repos
                .insert("example-org/tool".to_owned(), available("example-org/tool"));
            fake.releases.insert(
                "example-org/tool".to_owned(),
                Reply {
                    etag: Some("\"page-1\"".to_owned()),
                    ..Reply::ok(page)
                },
            );
            fake.assets.insert("tool.txt".to_owned(), content.clone());
        }
        upstream_repo(&harness, "example-org/tool");
        let watchlist = "[[github]]\nrepo = \"example-org/tool\"\n";
        harness.pass(watchlist).await;
        let database = harness.pass(watchlist).await;

        assert_eq!(
            harness.fake().asset_downloads,
            1,
            "the second pass finds it kept"
        );
        let stored = harness
            .data()
            .join("blobs/sha256")
            .join(&digest[..2])
            .join(&digest[2..4]);
        let compressed = stored.join(format!("{digest}.zst"));
        assert!(
            compressed.is_file(),
            "a compressible file is stored compressed under its digest"
        );
        let mut restored = Vec::new();
        let stored_file = StoredFile {
            path: compressed,
            compressed: true,
            cloud: None,
        };
        blob_store::read_stored(&stored_file, &mut restored).expect("the stored file reads back");
        assert!(
            restored == content,
            "the stored file decompresses to the downloaded bytes"
        );
        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(state.consecutive_failures, 0, "both passes succeeded");
    });
}

#[test]
fn a_release_file_that_fails_its_digest_is_not_kept() {
    block_on(async {
        let harness = Harness::start().await;
        let address = harness.address;
        let page = json!([{
            "id": 8,
            "tag_name": "v2.0.0",
            "assets": [{
                "id": 80,
                "name": "tampered.bin",
                "size": 5,
                "state": "uploaded",
                "digest": format!("sha256:{}", sha256_hex(b"other")),
                "browser_download_url": format!("http://{address}/assets/tampered.bin")
            }]
        }]);
        {
            let mut fake = harness.fake();
            fake.repos
                .insert("example-org/tool".to_owned(), available("example-org/tool"));
            fake.releases
                .insert("example-org/tool".to_owned(), Reply::ok(page));
            fake.assets
                .insert("tampered.bin".to_owned(), b"bytes".to_vec());
        }
        upstream_repo(&harness, "example-org/tool");
        let database = harness
            .pass("[[github]]\nrepo = \"example-org/tool\"\n")
            .await;

        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.consecutive_failures, 1,
            "a digest mismatch fails the check"
        );
        let leftovers = fs::read_dir(harness.data().join("tmp"))
            .expect("tmp")
            .count();
        assert_eq!(leftovers, 0, "the rejected download is deleted");
    });
}

#[test]
fn three_failed_checks_alert_once_and_recovery_alerts() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        for _ in 0..4 {
            harness.pass(REPO_LIST).await;
        }
        assert_eq!(
            harness.fake().discord.len(),
            1,
            "the third failure alerts, the fourth doesn't"
        );
        assert!(
            harness.fake().discord[0].contains("failed 3 checks"),
            "the alert counts the failures: {}",
            harness.fake().discord[0]
        );

        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        upstream_repo(&harness, "example-org/tool");
        harness.pass(REPO_LIST).await;
        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 2, "recovery alerts: {sent:?}");
        assert!(
            sent[1].contains("kept again"),
            "the second says it recovered: {}",
            sent[1]
        );
    });
}

/// A model listing with one large file, named by SHA-256, and one small file, named by its git
/// blob id, as the Hub lists them with `?blobs=true`.
fn model_listing(revision: &str, weights: &[u8], config: &[u8]) -> Value {
    use sha1::{Digest as _, Sha1};

    let mut blob = Sha1::new();
    blob.update(format!("blob {}\0", config.len()).as_bytes());
    blob.update(config);
    let blob_id = hex(&blob.finalize());
    json!({
        "id": "example-lab/tiny",
        "sha": revision,
        "disabled": false,
        "gated": false,
        "siblings": [
            {
                "rfilename": "weights/model.safetensors",
                "size": weights.len(),
                "blobId": "0000000000000000000000000000000000000000",
                "lfs": {"sha256": sha256_hex(weights), "size": weights.len(), "pointerSize": 130}
            },
            {"rfilename": "config.json", "size": config.len(), "blobId": blob_id}
        ]
    })
}

const MODEL_LIST: &str = "[[huggingface]]\nmodel = \"example-lab/tiny\"\n";

#[test]
fn a_new_model_revision_downloads_only_changed_files() {
    block_on(async {
        let harness = Harness::start().await;
        let weights = vec![7_u8; 4096];
        let first_config = b"{\"layers\": 2}".to_vec();
        let second_config = b"{\"layers\": 3}".to_vec();
        let first = "1111111111111111111111111111111111111111";
        let second = "2222222222222222222222222222222222222222";
        {
            let mut fake = harness.fake();
            fake.models.insert(
                "example-lab/tiny".to_owned(),
                Reply::ok(model_listing(first, &weights, &first_config)),
            );
            for (revision, config) in [(first, &first_config), (second, &second_config)] {
                fake.files.insert(
                    format!("example-lab/tiny/{revision}/weights/model.safetensors"),
                    weights.clone(),
                );
                fake.files.insert(
                    format!("example-lab/tiny/{revision}/config.json"),
                    config.clone(),
                );
            }
        }
        harness.pass(MODEL_LIST).await;
        harness.fake().models.insert(
            "example-lab/tiny".to_owned(),
            Reply::ok(model_listing(second, &weights, &second_config)),
        );
        let database = harness.pass(MODEL_LIST).await;
        harness.pass(MODEL_LIST).await;

        let downloads = harness.fake().file_downloads.clone();
        assert_eq!(
            downloads["weights/model.safetensors"], 1,
            "unchanged weights download once"
        );
        assert_eq!(
            downloads["config.json"], 2,
            "the changed file downloads per revision"
        );
        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.model_revision.as_deref(),
            Some(second),
            "the newest revision is complete"
        );
        assert_eq!(state.consecutive_failures, 0, "every pass succeeded");
    });
}

#[test]
fn a_model_file_with_the_wrong_blob_id_fails_the_check() {
    block_on(async {
        let harness = Harness::start().await;
        let revision = "3333333333333333333333333333333333333333";
        let weights = vec![1_u8; 64];
        {
            let mut fake = harness.fake();
            fake.models.insert(
                "example-lab/tiny".to_owned(),
                Reply::ok(model_listing(revision, &weights, b"listed")),
            );
            fake.files.insert(
                format!("example-lab/tiny/{revision}/weights/model.safetensors"),
                weights.clone(),
            );
            fake.files.insert(
                format!("example-lab/tiny/{revision}/config.json"),
                b"served".to_vec(),
            );
        }
        let database = harness.pass(MODEL_LIST).await;
        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.consecutive_failures, 1,
            "a mismatched file fails the check"
        );
        assert_eq!(state.model_revision, None, "the revision isn't complete");
    });
}

#[test]
fn a_disabled_model_alerts_as_taken_down() {
    block_on(async {
        let harness = Harness::start().await;
        let disabled =
            json!({"id": "example-lab/tiny", "sha": "abc", "disabled": true, "siblings": []});
        harness
            .fake()
            .models
            .insert("example-lab/tiny".to_owned(), Reply::ok(disabled));
        let database = harness.pass(MODEL_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 1, "one alert: {sent:?}");
        assert!(
            sent[0].contains("Hugging Face disabled the model"),
            "it says why: {}",
            sent[0]
        );
        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::TakenDown,
            "recorded as taken down"
        );
    });
}

#[test]
fn one_bad_release_file_does_not_stop_the_others() {
    block_on(async {
        let harness = Harness::start().await;
        let address = harness.address;
        let good = b"a good file".to_vec();
        let page = json!([{
            "id": 9,
            "tag_name": "v3.0.0",
            "assets": [
                {
                    "id": 90,
                    "name": "tampered.bin",
                    "size": 5,
                    "state": "uploaded",
                    "digest": format!("sha256:{}", sha256_hex(b"other")),
                    "browser_download_url": format!("http://{address}/assets/tampered.bin")
                },
                {
                    "id": 91,
                    "name": "good.bin",
                    "size": good.len(),
                    "state": "uploaded",
                    "digest": format!("sha256:{}", sha256_hex(&good)),
                    "browser_download_url": format!("http://{address}/assets/good.bin")
                }
            ]
        }]);
        {
            let mut fake = harness.fake();
            fake.repos
                .insert("example-org/tool".to_owned(), available("example-org/tool"));
            fake.releases.insert(
                "example-org/tool".to_owned(),
                Reply {
                    etag: Some("\"page-1\"".to_owned()),
                    ..Reply::ok(page)
                },
            );
            fake.assets
                .insert("tampered.bin".to_owned(), b"bytes".to_vec());
            fake.assets.insert("good.bin".to_owned(), good.clone());
        }
        upstream_repo(&harness, "example-org/tool");
        let watchlist = "[[github]]\nrepo = \"example-org/tool\"\n";
        let database = harness.pass(watchlist).await;

        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.consecutive_failures, 1,
            "the bad file fails the check"
        );
        assert_eq!(
            state.releases_etag, None,
            "a scan with a failure isn't recorded as complete"
        );
        let kept = database
            .asset_sha256("github:example-org/tool", 91)
            .await
            .expect("the query");
        assert!(
            kept.is_some(),
            "the good file after the bad one is still kept"
        );

        harness.pass(watchlist).await;
        assert_eq!(
            harness.fake().asset_downloads,
            3,
            "the next pass retries only the bad file"
        );
    });
}

#[test]
fn a_repository_that_fails_then_disappears_does_not_claim_to_be_kept() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        for _ in 0..3 {
            harness.pass(REPO_LIST).await;
        }
        harness.fake().repos.remove("example-org/tool");
        let database = harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(
            sent.len(),
            2,
            "the failures, then the disappearance: {sent:?}"
        );
        assert!(
            sent[1].contains("is gone"),
            "the second says it's gone: {}",
            sent[1]
        );
        assert!(
            sent[1].contains("never; no copy was kept"),
            "nothing was ever copied: {}",
            sent[1]
        );
        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.last_success_at, None,
            "a check that found it gone kept nothing"
        );
        assert_eq!(state.consecutive_failures, 0, "the check itself worked");
    });
}

#[test]
fn a_blocked_repository_under_github_terms_is_taken_down() {
    block_on(async {
        let harness = Harness::start().await;
        let blocked = json!({
            "message": "Repository access blocked",
            "block": {"reason": "tos", "created_at": "2026-11-01T00:00:00Z"}
        });
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), Reply::status(403, blocked));
        let database = harness.pass(REPO_LIST).await;

        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::TakenDown,
            "a 403 with a block"
        );
        assert!(
            harness.fake().discord[0].contains("Reason: tos."),
            "the alert gives the reason"
        );
    });
}

#[test]
fn a_failed_lfs_fetch_is_retried_without_new_snapshots() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        fs::write(
            work.join(".gitattributes"),
            "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        )
        .expect("the attributes");
        let pointer = format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize 5\n",
            sha256_hex(b"bytes")
        );
        fs::write(work.join("data.bin"), pointer).expect("the pointer");
        git(&work, &["add", ".gitattributes", "data.bin"]);
        git(
            &work,
            &["commit", "--quiet", "-m", "an LFS file the server lacks"],
        );
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        let database = harness.pass(REPO_LIST).await;

        let state = database
            .item_state("github:example-org/tool")
            .await
            .expect("the item");
        assert_eq!(
            state.consecutive_failures, 2,
            "each pass retries the missing LFS file"
        );
        assert!(state.lfs_pending, "the LFS fetch is still owed");
        let mirror = harness.mirror("example-org/tool");
        assert_eq!(snapshots(&mirror).len(), 1, "the retry adds no snapshot");
        let refs = database
            .current_refs("github:example-org/tool")
            .await
            .expect("the refs");
        assert!(
            refs.contains_key("refs/heads/main"),
            "the code itself was recorded"
        );
    });
}

#[test]
fn a_model_hub_403_that_says_disabled_is_taken_down() {
    block_on(async {
        let harness = Harness::start().await;
        let message = "Access to this resource is disabled.";
        let refused = Reply {
            error_message: Some(message.to_owned()),
            ..Reply::status(403, json!({ "error": message }))
        };
        harness
            .fake()
            .models
            .insert("example-lab/tiny".to_owned(), refused);
        let database = harness.pass(MODEL_LIST).await;

        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::TakenDown,
            "the Hub's 403 for a disabled model"
        );
        assert_eq!(harness.fake().discord.len(), 1, "one takedown alert");
    });
}

#[test]
fn a_rejected_hugging_face_token_fails_instead_of_calling_models_gone() {
    block_on(async {
        let harness = Harness::start().await;
        let listing = model_listing("4444444444444444444444444444444444444444", b"w", b"c");
        {
            let mut fake = harness.fake();
            fake.models
                .insert("example-lab/tiny".to_owned(), Reply::ok(listing));
            fake.rejects_tokens = true;
        }
        let database = harness.pass_with(MODEL_LIST, Some("expired-token")).await;

        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::Unknown,
            "a bad token says nothing about the model"
        );
        assert_eq!(state.consecutive_failures, 1, "the check fails");
        assert!(harness.fake().discord.is_empty(), "no false \"gone\" alert");

        harness.fake().models.clear();
        let database = harness.pass_with(MODEL_LIST, Some("expired-token")).await;
        let state = database
            .item_state("huggingface:example-lab/tiny")
            .await
            .expect("the item");
        assert_eq!(
            state.availability,
            Availability::Gone,
            "401 with and without the token is gone"
        );
    });
}

async fn get_json(address: SocketAddr, path: &str) -> Value {
    let response = reqwest::get(format!("http://{address}{path}"))
        .await
        .expect("the request");
    assert!(
        response.status().is_success(),
        "GET {path} answered {}",
        response.status()
    );
    response.json().await.expect("a JSON body")
}

async fn get_bytes(address: SocketAddr, path: &str) -> Vec<u8> {
    let response = reqwest::get(format!("http://{address}{path}"))
        .await
        .expect("the request");
    assert!(
        response.status().is_success(),
        "GET {path} answered {}",
        response.status()
    );
    response.bytes().await.expect("a body").to_vec()
}

async fn status_of(address: SocketAddr, path: &str) -> u16 {
    reqwest::get(format!("http://{address}{path}"))
        .await
        .expect("the request")
        .status()
        .as_u16()
}

/// Checks the three downloads git streams for `first`: a file, a commit's `.tar.gz` that a
/// repository's `export-ignore` can't trim, and a bundle.
async fn check_downloads(harness: &Harness, address: SocketAddr, first: &str) {
    let repo = "/api/items/github/example-org/tool";
    let raw = get_bytes(address, &format!("{repo}/raw?oid={first}&path=src/lib.rs")).await;
    assert_eq!(raw, b"fn kept() {}\n", "the raw download");
    let shown = reqwest::get(format!(
        "http://{address}{repo}/raw?oid={first}&path=src/lib.rs&inline=1"
    ))
    .await
    .expect("the request");
    let headers = shown.headers();
    assert_eq!(
        headers[header::CONTENT_TYPE],
        "text/plain; charset=utf-8",
        "shown as text"
    );
    assert!(
        headers[header::CONTENT_DISPOSITION]
            .to_str()
            .is_ok_and(|value| value.starts_with("inline;")),
        "shown in the browser: {headers:?}"
    );
    let archive = get_bytes(address, &format!("{repo}/archive?oid={first}")).await;
    let tarball = harness.dir.path().join("archive.tar.gz");
    fs::write(&tarball, &archive).expect("the archive is saved");
    let members = Command::new("tar")
        .arg("-tzf")
        .arg(&tarball)
        .output()
        .expect("tar runs");
    let members = String::from_utf8_lossy(&members.stdout).into_owned();
    assert!(
        members.lines().any(|line| line == "src/lib.rs"),
        "the repository's export-ignore doesn't hide a file from the download: {members}"
    );
    assert_eq!(
        archive.get(..2),
        Some(&[0x1f_u8, 0x8b][..]),
        "a gzip stream"
    );
    let bundle = get_bytes(address, &format!("{repo}/bundle")).await;
    assert!(
        bundle.starts_with(b"# v2 git bundle") || bundle.starts_with(b"# v3 git bundle"),
        "a git bundle"
    );
}

/// `GET path` as a caller that accepts `encodings`, unpacking nothing.
async fn get_accepting(address: SocketAddr, path: &str, encodings: &str) -> reqwest::Response {
    Client::new()
        .get(format!("http://{address}{path}"))
        .header(header::ACCEPT_ENCODING, encodings)
        .send()
        .await
        .expect("the request")
}

fn header_of(response: &reqwest::Response, name: HeaderName) -> Option<&str> {
    response
        .headers()
        .get(name)
        .map(|value| value.to_str().expect("a text header"))
}

fn gunzip(packed: &[u8]) -> Vec<u8> {
    use std::io::Read as _;

    let mut whole = Vec::new();
    GzDecoder::new(packed)
        .read_to_end(&mut whole)
        .expect("a gzip stream");
    whole
}

#[test]
fn answers_are_packed_as_the_caller_accepts_and_downloads_never_are() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let text = "one line of a long file\n".repeat(200);
        fs::write(work.join("long.txt"), &text).expect("a file");
        git(&work, &["add", "long.txt"]);
        let head = commit(&work, "README.md", "first version");
        git(&work, &["push", "--quiet", "origin", "HEAD:main"]);
        harness.pass(REPO_LIST).await;
        let address = harness.dashboard(REPO_LIST, None).await.address;

        let repo = "/api/items/github/example-org/tool";
        let blob = format!("{repo}/blob?oid={head}&path=long.txt");
        let whole = get_accepting(address, &blob, "identity, gzip;q=0, br;q=0").await;
        assert_eq!(whole.status().as_u16(), 200, "the file");
        assert_eq!(header_of(&whole, header::CONTENT_ENCODING), None, "refused");
        assert_eq!(
            header_of(&whole, header::VARY),
            Some("accept-encoding"),
            "a cache keeps the copies apart"
        );
        let whole = whole.bytes().await.expect("a body");
        assert_eq!(get_bytes(address, &blob).await, whole, "unasked");
        for coding in ["br", "gzip"] {
            let packed = get_accepting(address, &blob, coding).await;
            assert_eq!(
                header_of(&packed, header::CONTENT_ENCODING),
                Some(coding),
                "packed"
            );
            let packed = packed.bytes().await.expect("a body");
            assert!(
                packed.len() * 2 < whole.len(),
                "{coding} is {} of {} bytes",
                packed.len(),
                whole.len()
            );
            if coding == "gzip" {
                assert_eq!(gunzip(&packed), whole, "it unpacks to the same");
            }
        }

        for path in [
            format!("{repo}/raw?oid={head}&path=long.txt"),
            format!("{repo}/raw?oid={head}&path=long.txt&inline=1"),
            format!("{repo}/archive?oid={head}"),
            format!("{repo}/bundle"),
        ] {
            let download = get_accepting(address, &path, "br, gzip").await;
            assert_eq!(download.status().as_u16(), 200, "{path}");
            assert_eq!(
                header_of(&download, header::CONTENT_ENCODING),
                None,
                "{path}"
            );
            assert_eq!(header_of(&download, header::VARY), None, "{path}");
            if path.contains("/raw") {
                assert_eq!(download.text().await.expect("a body"), text, "{path}");
            }
        }
    });
}

#[test]
fn an_answer_the_browser_holds_is_a_304_until_it_changes() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "README.md", "first version");
        let address = harness.dashboard(REPO_LIST, None).await.address;
        let holding = async |path: &str, tag: &str| {
            Client::new()
                .get(format!("http://{address}{path}"))
                .header(header::IF_NONE_MATCH, tag)
                .header(header::ACCEPT_ENCODING, "br")
                .send()
                .await
                .expect("the request")
        };

        let alerts = get_accepting(address, "/api/alerts", "br").await;
        let tag = header_of(&alerts, header::ETAG).expect("a tag").to_owned();
        assert_eq!(
            header_of(&alerts, header::CACHE_CONTROL),
            Some("private, no-cache"),
            "asked about each time"
        );
        for held in [tag.clone(), format!("\"other\", {tag}")] {
            let same = holding("/api/alerts", &held).await;
            assert_eq!(same.status().as_u16(), 304, "{held}");
            assert_eq!(header_of(&same, header::ETAG), Some(tag.as_str()), "{held}");
            assert_eq!(
                header_of(&same, header::VARY),
                Some("accept-encoding"),
                "{held}"
            );
            assert!(same.bytes().await.expect("no body").is_empty(), "{held}");
        }
        let stranger = holding("/api/alerts", "W/\"0\"").await;
        assert_eq!(stranger.status().as_u16(), 200, "another tag");

        let before = get_accepting(address, "/api/overview", "br").await;
        let tag = header_of(&before, header::ETAG).expect("a tag").to_owned();
        harness.pass(REPO_LIST).await;
        let after = holding("/api/overview", &tag).await;
        assert_eq!(after.status().as_u16(), 200, "a pass changes the overview");
        assert_ne!(header_of(&after, header::ETAG), Some(tag.as_str()), "new");
    });
}

#[test]
fn a_file_without_a_smaller_copy_goes_as_the_next_best() {
    block_on(async {
        let harness = Harness::start().await;
        let web = harness.dir.path().join("web");
        fs::create_dir_all(web.join("assets")).expect("the web directory");
        for [name, content] in [
            ["index.html", "the page"],
            ["assets/both.js", "raw"],
            ["assets/both.js.br", "br copy"],
            ["assets/both.js.gz", "gz copy"],
            ["assets/br-only.js", "raw"],
            ["assets/br-only.js.br", "br copy"],
            ["assets/gz-only.js", "raw"],
            ["assets/gz-only.js.gz", "gz copy"],
            ["assets/neither.js", "raw"],
        ] {
            fs::write(web.join(name), content).expect("a file of the build");
        }
        let address = harness.dashboard(REPO_LIST, Some(web)).await.address;
        for (name, accepts, coding) in [
            ("both", "gzip, br", Some("br")),
            ("both", "gzip", Some("gzip")),
            ("br-only", "gzip, br", Some("br")),
            ("br-only", "gzip", None),
            ("gz-only", "gzip, br", Some("gzip")),
            ("gz-only", "br", None),
            ("neither", "gzip, br", None),
        ] {
            let sent = get_accepting(address, &format!("/assets/{name}.js"), accepts).await;
            assert_eq!(sent.status().as_u16(), 200, "{name} for {accepts}");
            assert_eq!(
                header_of(&sent, header::CONTENT_ENCODING),
                coding,
                "{name} for {accepts}"
            );
            let content = match coding {
                Some("br") => "br copy",
                Some(_) => "gz copy",
                None => "raw",
            };
            assert_eq!(
                sent.text().await.expect("a body"),
                content,
                "{name} for {accepts}"
            );
        }
    });
}

/// Other work on the disk moves its free space, so this asks until it held still around a read.
#[test]
fn the_overview_gives_the_exact_free_space() {
    block_on(async {
        let harness = Harness::start().await;
        let address = harness.dashboard(REPO_LIST, None).await.address;
        let data = harness.config(REPO_LIST).data_dir;
        let free = || disk_space::free_bytes(&data).expect("the disk's free space");
        for _ in 0..500 {
            let before = free();
            let overview = get_json(address, "/api/overview").await;
            if free() == before {
                assert_eq!(
                    overview["disk"]["free_bytes"].as_u64(),
                    Some(before),
                    "not rounded, so a nearly full disk never reads as full"
                );
                return;
            }
        }
        panic!("the disk's free space never held still");
    });
}

#[test]
fn the_built_ui_is_sent_packed_and_only_its_hashed_files_are_kept() {
    block_on(async {
        let harness = Harness::start().await;
        let web = harness.dir.path().join("web");
        fs::create_dir_all(web.join("assets")).expect("the web directory");
        for [name, content] in [
            ["index.html", "the page"],
            ["assets/index-1a2b3c4d.js", "the script"],
            ["assets/index-1a2b3c4d.js.br", "br copy"],
            ["assets/index-1a2b3c4d.js.gz", "gz copy"],
        ] {
            fs::write(web.join(name), content).expect("a file of the build");
        }
        let address = harness.dashboard(REPO_LIST, Some(web)).await.address;

        let script = "/assets/index-1a2b3c4d.js";
        for (accepts, coding, content) in [
            ("gzip, deflate, br, zstd", Some("br"), "br copy"),
            ("gzip", Some("gzip"), "gz copy"),
            ("br;q=0, gzip;q=0.5", Some("gzip"), "gz copy"),
            ("gzip;q=0, br;q=0", None, "the script"),
        ] {
            let sent = get_accepting(address, script, accepts).await;
            assert_eq!(
                header_of(&sent, header::CONTENT_ENCODING),
                coding,
                "{accepts}"
            );
            assert_eq!(
                header_of(&sent, header::VARY),
                Some("accept-encoding"),
                "{accepts}"
            );
            assert_eq!(
                header_of(&sent, header::CACHE_CONTROL),
                Some("public, max-age=31536000, immutable"),
                "{accepts}"
            );
            assert_eq!(
                header_of(&sent, header::CONTENT_TYPE),
                Some("text/javascript; charset=utf-8"),
                "{accepts}"
            );
            assert_eq!(sent.text().await.expect("a body"), content, "{accepts}");
        }

        let head = Client::new()
            .head(format!("http://{address}{script}"))
            .header(header::ACCEPT_ENCODING, "br")
            .send()
            .await
            .expect("the request");
        assert_eq!(
            header_of(&head, header::CONTENT_ENCODING),
            Some("br"),
            "HEAD"
        );
        assert_eq!(header_of(&head, header::CONTENT_LENGTH), Some("7"), "HEAD");

        for path in [
            "/",
            "/index.html",
            "/watchlist",
            "/items/github/example-org/chart.js",
            "/items/github/example-org/tool/code/src/main.css",
        ] {
            let page = Client::new()
                .get(format!("http://{address}{path}"))
                .header(header::IF_MODIFIED_SINCE, "Fri, 01 Jan 2100 00:00:00 GMT")
                .header(header::RANGE, "bytes=0-2")
                .send()
                .await
                .expect("the request");
            assert_eq!(
                page.status().as_u16(),
                200,
                "{path} whole, whatever its time"
            );
            assert_eq!(
                header_of(&page, header::CACHE_CONTROL),
                Some("no-cache"),
                "{path}"
            );
            assert_eq!(page.text().await.expect("a body"), "the page", "{path}");
        }

        for path in [
            "/assets/index-gone.js",
            "/assets/sans-gone.woff2",
            "/Diff-064we1k9.js",
            "/shiki-xbqxssyv.js",
            "/index-gone.css",
        ] {
            let missing = get_accepting(address, path, "br").await;
            assert_eq!(missing.status().as_u16(), 404, "{path}");
            assert!(
                header_of(&missing, header::CONTENT_TYPE)
                    .is_some_and(|value| !value.starts_with("text/html")),
                "{path} isn't the page"
            );
        }
    });
}

#[test]
fn only_the_overview_gets_the_page_drawn_for_it() {
    block_on(async {
        let harness = Harness::start().await;
        let web = harness.dir.path().join("web");
        fs::create_dir_all(&web).expect("the web directory");
        for [name, content] in [
            ["index.html", "the page"],
            ["overview.html", "the drawn page"],
        ] {
            fs::write(web.join(name), content).expect("a file of the build");
        }
        let address = harness.dashboard(REPO_LIST, Some(web)).await.address;
        for (path, content) in [
            ("/", "the drawn page"),
            ("/?from=a-link", "the drawn page"),
            ("/watchlist", "the page"),
            ("/index.html", "the page"),
            ("/overview.html", "the page"),
        ] {
            let page = get_accepting(address, path, "br").await;
            assert_eq!(
                header_of(&page, header::CACHE_CONTROL),
                Some("no-cache"),
                "{path}"
            );
            assert_eq!(page.text().await.expect("a body"), content, "{path}");
        }
    });
}

#[test]
fn the_dashboard_shows_code_history_and_a_force_push() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        fs::create_dir_all(work.join("src")).expect("a directory");
        fs::write(work.join("src/lib.rs"), "fn kept() {}\n").expect("a file");
        fs::write(work.join(".gitattributes"), "src/lib.rs export-ignore\n").expect("attributes");
        git(&work, &["add", "src/lib.rs", ".gitattributes"]);
        let first = commit(&work, "README.md", "first version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        git(&work, &["checkout", "--quiet", "--orphan", "rewritten"]);
        git(&work, &["rm", "--quiet", "-r", "--cached", "src"]);
        let replacement = commit(&work, "README.md", "history rewritten");
        git(
            &work,
            &["push", "--quiet", "--force", "origin", "rewritten:main"],
        );
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let repo = "/api/items/github/example-org/tool";

        let overview = get_json(address, "/api/overview").await;
        assert_eq!(
            overview["items"][0]["versions"], 2,
            "two snapshots: {overview}"
        );
        assert!(
            overview["disk"]["total_bytes"].as_u64() > Some(0),
            "the disk: {overview}"
        );
        let detail = get_json(address, repo).await;
        assert_eq!(
            detail["default_branch"], "refs/heads/main",
            "upstream's HEAD: {detail}"
        );
        let snapshots = detail["snapshots"].as_array().expect("snapshots");
        assert_eq!(
            snapshots[0]["changes"][0]["oid"],
            replacement.as_str(),
            "newest first"
        );
        let older = snapshots[1]["name"].as_str().expect("a name");
        let refs = get_json(address, &format!("{repo}/refs?snapshot={older}")).await;
        assert_eq!(
            refs[0]["oid"],
            first.as_str(),
            "the branch as it was before the force-push"
        );

        let tree = get_json(address, &format!("{repo}/tree?oid={first}")).await;
        let names: Vec<&str> = tree
            .as_array()
            .expect("a tree")
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert_eq!(
            names,
            ["src", ".gitattributes", "README.md"],
            "directories first"
        );
        let file = get_json(address, &format!("{repo}/blob?oid={first}&path=src/lib.rs")).await;
        assert_eq!(file["text"], "fn kept() {}\n", "the file's text");
        check_downloads(&harness, address, &first).await;
        let log = get_json(address, &format!("{repo}/log?oid={first}")).await;
        assert_eq!(
            log["commits"].as_array().map(Vec::len),
            Some(1),
            "one commit: {log}"
        );
        let commit_patch = get_json(address, &format!("{repo}/commit?oid={first}")).await;
        assert!(
            commit_patch["patch"]
                .as_str()
                .is_some_and(|p| p.contains("+fn kept() {}")),
            "the root commit's patch"
        );
        let compare = get_json(
            address,
            &format!("{repo}/compare?from={first}&to={replacement}"),
        )
        .await;
        let patch = compare["patch"].as_str().expect("a patch");
        assert!(
            patch.contains("-fn kept() {}"),
            "the force-push removed src/lib.rs: {patch}"
        );
    });
}

#[test]
fn the_dashboard_refuses_bad_input_and_unknown_items() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let head = commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let repo = "/api/items/github/example-org/tool";

        assert_eq!(
            status_of(address, &format!("{repo}/tree?oid=HEAD")).await,
            400,
            "a revision expression"
        );
        assert_eq!(
            status_of(address, &format!("{repo}/blob?oid={head}&path=../x")).await,
            400,
            "climbing"
        );
        assert_eq!(
            status_of(address, &format!("{repo}/blob?oid={head}&path=missing")).await,
            404,
            "no such file"
        );
        assert_eq!(
            status_of(address, "/api/items/github/example-org/other").await,
            404,
            "not watched"
        );
        assert_eq!(
            status_of(address, &format!("/api/blobs/{}", "0".repeat(64))).await,
            404,
            "not stored"
        );
        assert_eq!(
            status_of(address, "/api/nothing").await,
            404,
            "no such route"
        );
        assert_eq!(
            status_of(address, "/").await,
            404,
            "no web UI in this build"
        );
        let missing_dir = format!("{repo}/tree?oid={head}&path=missing");
        assert_eq!(
            status_of(address, &missing_dir).await,
            404,
            "no such directory"
        );
        let file_as_dir = format!("{repo}/tree?oid={head}&path=a.txt");
        assert_eq!(
            status_of(address, &file_as_dir).await,
            404,
            "a file isn't a directory"
        );
        let missing_file = format!("{repo}/raw?oid={head}&path=missing");
        assert_eq!(
            status_of(address, &missing_file).await,
            404,
            "no such file to download"
        );

        let client = Client::new();
        let rebound = client
            .get(format!("http://{address}/api/overview"))
            .header("host", "evil.example.com")
            .send()
            .await
            .expect("the request");
        assert_eq!(rebound.status().as_u16(), 403, "a DNS-rebinding host name");
    });
}

#[test]
fn the_dashboard_answers_errors_as_json_and_refuses_framing() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let repo = "/api/items/github/example-org/tool";

        let malformed = reqwest::get(format!("http://{address}{repo}/tree"))
            .await
            .expect("the request");
        assert_eq!(malformed.status().as_u16(), 400, "a missing oid");
        let body: Value = malformed
            .json()
            .await
            .expect("axum's own errors come back as JSON");
        assert!(body["error"].is_string(), "the error shape: {body}");
        let wrong_method = Client::new()
            .patch(format!("http://{address}/api/overview"))
            .header("x-mirrorwatch", "1")
            .header("content-type", "application/json")
            .send()
            .await
            .expect("the request");
        assert_eq!(wrong_method.status().as_u16(), 405, "no PATCH");
        let body: Value = wrong_method.json().await.expect("a 405 comes back as JSON");
        assert!(body["error"].is_string(), "the error shape: {body}");

        let page = reqwest::get(format!("http://{address}/api/overview"))
            .await
            .expect("the request");
        let frame = page
            .headers()
            .get("x-frame-options")
            .and_then(|value| value.to_str().ok());
        assert_eq!(frame, Some("DENY"), "no other site may frame the dashboard");
    });
}

#[test]
fn diffs_name_files_as_written() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let head = commit(&work, "café.txt", "accented name");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;

        let diff = get_json(
            address,
            &format!("/api/items/github/example-org/tool/commit?oid={head}"),
        )
        .await;
        let patch = diff["patch"].as_str().expect("a patch");
        assert!(
            patch.contains("b/café.txt"),
            "the name isn't escaped: {patch}"
        );
    });
}

#[test]
fn the_watchlist_is_edited_through_the_dashboard() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard {
            address,
            config_path,
        } = harness.dashboard(REPO_LIST, None).await;
        let client = Client::new();
        let url = format!("http://{address}/api/watchlist");
        let entry = json!({"kind": "huggingface", "name": "example-lab/tiny", "note": "small"});

        let forged = client
            .post(&url)
            .json(&entry)
            .send()
            .await
            .expect("the request");
        assert_eq!(
            forged.status().as_u16(),
            403,
            "a change without the CSRF header"
        );
        let added = client
            .post(&url)
            .header("x-mirrorwatch", "1")
            .json(&entry)
            .send()
            .await
            .expect("the request");
        assert_eq!(added.status().as_u16(), 201, "added");
        let duplicate = client
            .post(&url)
            .header("x-mirrorwatch", "1")
            .json(&entry)
            .send()
            .await
            .expect("the request");
        assert_eq!(duplicate.status().as_u16(), 400, "already listed");

        let list = get_json(address, "/api/watchlist").await;
        assert_eq!(
            list["entries"].as_array().map(Vec::len),
            Some(2),
            "both entries: {list}"
        );
        let edited = client
            .put(format!("{url}/github/example-org/tool"))
            .header("x-mirrorwatch", "1")
            .json(&json!({"note": "edited", "releases": true}))
            .send()
            .await
            .expect("the request");
        assert_eq!(edited.status().as_u16(), 204, "edited");
        let removed = client
            .delete(format!("{url}/huggingface/example-lab/tiny"))
            .header("x-mirrorwatch", "1")
            .send()
            .await
            .expect("the request");
        assert_eq!(removed.status().as_u16(), 204, "removed");
        let settings = client
            .put(format!("http://{address}/api/settings"))
            .header("x-mirrorwatch", "1")
            .json(&json!({"interval_minutes": 30, "min_free_gb": 0, "reserve_gb": 0, "zstd_level": 3, "parallel_checks": 4}))
            .send()
            .await
            .expect("the request");
        assert_eq!(settings.status().as_u16(), 204, "settings saved");
        let refused = client
            .put(format!("http://{address}/api/settings"))
            .header("x-mirrorwatch", "1")
            .json(&json!({"interval_minutes": 30, "min_free_gb": 20, "reserve_gb": 5, "zstd_level": 25, "parallel_checks": 2}))
            .send()
            .await
            .expect("the request");
        assert_eq!(refused.status().as_u16(), 400, "zstd 25 is out of range");

        let config = Config::load(&config_path).expect("the file stays valid");
        let entries = config.entries();
        assert_eq!(entries.len(), 1, "only the repository is left");
        assert_eq!(
            entries[0].note.as_deref(),
            Some("edited"),
            "the note changed"
        );
        assert!(entries[0].releases, "releases turned on");
        assert_eq!(config.zstd_level, 3, "the refused settings weren't written");
        assert_eq!(
            config.parallel_checks, 4,
            "the saved count, not the refused one"
        );
    });
}

#[test]
fn storage_settings_are_checked_before_they_are_saved() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard {
            address,
            config_path,
        } = harness.dashboard(REPO_LIST, None).await;
        let client = Client::new();
        let url = format!("http://{address}/api/storage");

        let shown = get_json(address, "/api/storage").await;
        assert_eq!(
            shown["settings"]["mode"], "local",
            "local by default: {shown}"
        );
        assert_eq!(
            shown["settings"]["prefix"], "mirrorwatch",
            "the default prefix"
        );
        assert_eq!(
            shown["secrets"]["archive_key"], false,
            "says which secrets are set, never their values: {shown}"
        );
        assert_eq!(shown["locked"], false, "nothing uploaded yet");

        let put = |body: Value| {
            let client = client.clone();
            let url = url.clone();
            async move {
                client
                    .put(url)
                    .header("x-mirrorwatch", "1")
                    .json(&body)
                    .send()
                    .await
                    .expect("the request")
            }
        };
        let bucket = json!({
            "mode": "both",
            "endpoint": "http://127.0.0.1:9",
            "bucket": "test-bucket",
            "region": "r1",
            "prefix": "mirrorwatch",
            "upload_mbps": 0
        });
        let without_secrets = put(bucket).await;
        assert_eq!(without_secrets.status().as_u16(), 400, "no credentials");
        let message = without_secrets.text().await.expect("the body");
        assert!(
            message.contains("S3_ACCESS_KEY_ID"),
            "names the missing credential: {message}"
        );
        let cloud_without_bucket = put(json!({
            "mode": "cloud", "endpoint": "", "bucket": "", "region": "", "prefix": "", "upload_mbps": 0
        }))
        .await;
        assert_eq!(
            cloud_without_bucket.status().as_u16(),
            400,
            "cloud needs a bucket"
        );
        let saved = put(json!({
            "mode": "local", "endpoint": "", "bucket": "", "region": "", "prefix": "", "upload_mbps": 25
        }))
        .await;
        assert_eq!(saved.status().as_u16(), 204, "local with a limit saves");

        let config = Config::load(&config_path).expect("the file stays valid");
        assert_eq!(config.storage.upload_mbps, 25, "the limit was written");
        assert!(config.storage.bucket.is_none(), "no bucket was written");
        assert!(config.entries().len() == 1, "the watchlist is untouched");
    });
}

#[test]
fn the_overview_shows_watchlist_edits_before_the_next_pass() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let client = Client::new();
        let url = format!("http://{address}/api/watchlist");
        let item = |overview: &Value, key: &str| {
            overview["items"]
                .as_array()
                .and_then(|items| items.iter().find(|item| item["key"] == key))
                .cloned()
        };

        let added = client
            .post(&url)
            .header("x-mirrorwatch", "1")
            .json(&json!({"kind": "huggingface", "name": "example-lab/tiny", "note": "small"}))
            .send()
            .await
            .expect("the request");
        assert_eq!(added.status().as_u16(), 201, "added");
        let overview = get_json(address, "/api/overview").await;
        let tiny = item(&overview, "huggingface:example-lab/tiny").expect("listed at once");
        assert_eq!(tiny["watched"], true, "{tiny}");
        assert_eq!(tiny["note"], "small", "{tiny}");
        assert!(overview["version"].is_string(), "{overview}");

        let edited = client
            .put(format!("{url}/huggingface/example-lab/tiny"))
            .header("x-mirrorwatch", "1")
            .json(&json!({"note": "edited", "releases": true}))
            .send()
            .await
            .expect("the request");
        assert_eq!(edited.status().as_u16(), 204, "edited");
        let overview = get_json(address, "/api/overview").await;
        let tiny = item(&overview, "huggingface:example-lab/tiny").expect("still listed");
        assert_eq!(tiny["note"], "edited", "{tiny}");

        let removed = client
            .delete(format!("{url}/huggingface/example-lab/tiny"))
            .header("x-mirrorwatch", "1")
            .send()
            .await
            .expect("the request");
        assert_eq!(removed.status().as_u16(), 204, "removed");
        let overview = get_json(address, "/api/overview").await;
        let tiny = item(&overview, "huggingface:example-lab/tiny").expect("kept, unwatched");
        assert_eq!(tiny["watched"], false, "{tiny}");
        let tool = item(&overview, "github:example-org/tool").expect("the other entry");
        assert_eq!(tool["watched"], true, "{tool}");
    });
}

#[test]
fn the_web_ui_falls_back_to_its_index_for_its_own_routes() {
    block_on(async {
        let harness = Harness::start().await;
        let web = harness.dir.path().join("web");
        fs::create_dir_all(web.join("assets")).expect("the web directory");
        fs::write(web.join("index.html"), "<main id=app></main>").expect("the index");
        fs::write(web.join("assets/app.js"), "console.log(1)").expect("a script");
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, Some(web)).await;

        assert_eq!(
            get_bytes(address, "/items/github/a/b").await,
            b"<main id=app></main>",
            "a UI route"
        );
        assert_eq!(
            get_bytes(address, "/assets/app.js").await,
            b"console.log(1)",
            "a built file"
        );
        assert_eq!(
            status_of(address, "/api/nothing").await,
            404,
            "the API doesn't fall back"
        );
    });
}

/// Writes `count` commits in a line on `branch` in `work` with one `git fast-import`, each at a
/// fixed time of its own, so their ids and their order never change, and returns their ids,
/// newest first.
fn imported_commits(work: &Path, branch: &str, count: u32) -> Vec<String> {
    use std::fmt::Write as _;
    use std::io::Write as _;

    let mut stream = String::new();
    for index in 0..count {
        let message = format!("commit {index}");
        let time = 1_700_000_000 + index;
        write!(
            stream,
            "commit refs/heads/{branch}\ncommitter Test <test@example.invalid> {time} +0000\n\
             data {}\n{message}\n",
            message.len()
        )
        .expect("writing to a String");
    }
    let mut child = Command::new("git")
        .current_dir(work)
        .args(["fast-import", "--quiet"])
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .stdin(Stdio::piped())
        .spawn()
        .expect("git fast-import starts");
    child
        .stdin
        .take()
        .expect("fast-import's standard input")
        .write_all(stream.as_bytes())
        .expect("the commits are written");
    let status = child.wait().expect("git fast-import finishes");
    assert!(status.success(), "git fast-import failed: {status}");
    git(work, &["rev-list", branch])
        .lines()
        .map(str::to_owned)
        .collect()
}

/// The change to `name` in the snapshot at `index` of an item page, newest first.
fn ref_change<'a>(detail: &'a Value, index: usize, name: &str) -> &'a Value {
    let changes = detail["snapshots"][index]["changes"]
        .as_array()
        .expect("the snapshot's changes");
    changes
        .iter()
        .find(|change| change["ref"] == name)
        .unwrap_or_else(|| panic!("snapshot {index} changed {name}: {detail}"))
}

/// The ids of a page of commits, as the log and compare answers list them.
fn commit_ids(commits: &Value) -> Vec<&str> {
    commits
        .as_array()
        .expect("a list of commits")
        .iter()
        .filter_map(|commit| commit["oid"].as_str())
        .collect()
}

/// The ids a history of three passes left, and the item page that shows it.
struct RewrittenHistory {
    first: String,
    second: String,
    replacement: String,
    v1_before: String,
    v2_before: String,
    detail: Value,
}

/// Three passes over one repository: `main` and the annotated tags `v1` and `v2` created; then
/// `main` fast-forwarded, `feature` branched and `v2` moved to the later commit; then `main`
/// force-pushed to an unrelated commit and `v1` moved there.
async fn rewritten_history() -> RewrittenHistory {
    let harness = Harness::start().await;
    harness
        .fake()
        .repos
        .insert("example-org/tool".to_owned(), available("example-org/tool"));
    let work = upstream_repo(&harness, "example-org/tool");
    let first = commit(&work, "a.txt", "first version");
    git(&work, &["tag", "-a", "-m", "release one", "v1"]);
    git(&work, &["tag", "-a", "-m", "release two", "v2"]);
    let v1_before = git(&work, &["rev-parse", "v1"]);
    let v2_before = git(&work, &["rev-parse", "v2"]);
    git(&work, &["push", "--quiet", "origin", "main", "v1", "v2"]);
    harness.pass(REPO_LIST).await;

    let second = commit(&work, "a.txt", "second version");
    git(&work, &["branch", "feature"]);
    git(&work, &["tag", "-f", "-a", "-m", "release two again", "v2"]);
    git(
        &work,
        &[
            "push", "--quiet", "--force", "origin", "main", "feature", "v2",
        ],
    );
    harness.pass(REPO_LIST).await;

    git(&work, &["checkout", "--quiet", "--orphan", "rewritten"]);
    let replacement = commit(&work, "a.txt", "history rewritten");
    git(&work, &["tag", "-f", "-a", "-m", "release one moved", "v1"]);
    git(
        &work,
        &[
            "push",
            "--quiet",
            "--force",
            "origin",
            "rewritten:main",
            "v1",
        ],
    );
    harness.pass(REPO_LIST).await;
    let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
    let detail = get_json(address, "/api/items/github/example-org/tool").await;
    RewrittenHistory {
        first,
        second,
        replacement,
        v1_before,
        v2_before,
        detail,
    }
}

#[test]
fn new_refs_and_fast_forwards_are_not_marked_forced() {
    block_on(async {
        let RewrittenHistory {
            first,
            second,
            v2_before,
            detail,
            ..
        } = rewritten_history().await;

        let created = ref_change(&detail, 2, "refs/heads/main");
        assert_eq!(created["oid"], first.as_str(), "the first copy: {created}");
        assert_eq!(
            created.get("previous_oid"),
            Some(&Value::Null),
            "a new ref replaced nothing: {created}"
        );
        assert_eq!(
            created["forced"], false,
            "a new ref wasn't forced: {created}"
        );

        let fast_forward = ref_change(&detail, 1, "refs/heads/main");
        assert_eq!(
            fast_forward["previous_oid"],
            first.as_str(),
            "what the branch named before: {fast_forward}"
        );
        assert_eq!(
            fast_forward["oid"],
            second.as_str(),
            "what it names now: {fast_forward}"
        );
        assert_eq!(
            fast_forward["forced"], false,
            "a fast-forward keeps history: {fast_forward}"
        );
        let branched = ref_change(&detail, 1, "refs/heads/feature");
        assert_eq!(
            branched.get("previous_oid"),
            Some(&Value::Null),
            "a branch new in a later snapshot replaced nothing: {branched}"
        );
        assert_eq!(branched["forced"], false, "a new branch: {branched}");
        let tag_forward = ref_change(&detail, 1, "refs/tags/v2");
        assert_eq!(
            tag_forward["previous_oid"],
            v2_before.as_str(),
            "an annotated tag's previous tag object: {tag_forward}"
        );
        assert_eq!(
            tag_forward["forced"], false,
            "a tag moved to a later commit keeps the earlier one: {tag_forward}"
        );
    });
}

#[test]
fn a_force_push_is_marked_with_what_it_replaced() {
    block_on(async {
        let RewrittenHistory {
            second,
            replacement,
            v1_before,
            detail,
            ..
        } = rewritten_history().await;

        let forced = ref_change(&detail, 0, "refs/heads/main");
        assert_eq!(
            forced["previous_oid"],
            second.as_str(),
            "what the force-push replaced: {forced}"
        );
        assert_eq!(
            forced["oid"],
            replacement.as_str(),
            "where it went: {forced}"
        );
        assert_eq!(forced["forced"], true, "a force-push: {forced}");
        let tag_moved = ref_change(&detail, 0, "refs/tags/v1");
        assert_eq!(
            tag_moved["previous_oid"],
            v1_before.as_str(),
            "the tag object it replaced: {tag_moved}"
        );
        assert_eq!(
            tag_moved["forced"], true,
            "a tag moved off its commit's history: {tag_moved}"
        );
    });
}

#[test]
fn the_dashboard_filters_history_by_path() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        fs::create_dir_all(work.join("src")).expect("a directory");
        let one = commit(&work, "a.txt", "one");
        let library = commit(&work, "src/lib.rs", "library");
        let two = commit(&work, "a.txt", "two");
        let main_file = commit(&work, "src/main.rs", "main");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let log = |path: &str| {
            format!("/api/items/github/example-org/tool/log?oid={main_file}&path={path}")
        };

        let directory = get_json(address, &log("src")).await;
        assert_eq!(
            commit_ids(&directory["commits"]),
            [main_file.as_str(), library.as_str()],
            "the commits that changed src: {directory}"
        );
        assert_eq!(directory["more"], false, "one page: {directory}");
        let file = get_json(address, &log("a.txt")).await;
        assert_eq!(
            commit_ids(&file["commits"]),
            [two.as_str(), one.as_str()],
            "the commits that changed a.txt: {file}"
        );
        let nested = get_json(address, &log("src/lib.rs/")).await;
        assert_eq!(
            commit_ids(&nested["commits"]),
            [library.as_str()],
            "a file in a directory, its trailing slash trimmed: {nested}"
        );
        let pattern = get_json(address, &log("*.txt")).await;
        assert_eq!(
            commit_ids(&pattern["commits"]),
            Vec::<&str>::new(),
            "a path is literal, not a pattern: {pattern}"
        );
        let whole = get_json(address, &log("")).await;
        assert_eq!(
            commit_ids(&whole["commits"]).len(),
            4,
            "an empty path is the whole history: {whole}"
        );
        assert_eq!(
            status_of(address, &log("../a.txt")).await,
            400,
            "climbing out of the tree"
        );
        assert_eq!(
            status_of(address, &log("src//lib.rs")).await,
            400,
            "an empty part"
        );
    });
}

#[test]
fn compare_lists_the_commits_a_force_push_dropped_and_added() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let base = commit(&work, "a.txt", "base");
        let dropped_first = commit(&work, "b.txt", "dropped first");
        let dropped_second = commit(&work, "b.txt", "dropped second");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        git(&work, &["reset", "--quiet", "--hard", &base]);
        let added = commit(&work, "c.txt", "added instead");
        git(&work, &["push", "--quiet", "--force", "origin", "main"]);
        let many = imported_commits(&work, "many", 60);
        git(&work, &["push", "--quiet", "origin", "many"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let repo = "/api/items/github/example-org/tool";

        let compare = get_json(
            address,
            &format!("{repo}/compare?from={dropped_second}&to={added}"),
        )
        .await;
        assert_eq!(
            commit_ids(&compare["removed"]),
            [dropped_second.as_str(), dropped_first.as_str()],
            "what the force-push dropped, newest first: {compare}"
        );
        assert_eq!(
            commit_ids(&compare["added"]),
            [added.as_str()],
            "what it added: {compare}"
        );
        assert_eq!(compare["more"], false, "nothing cut: {compare}");
        let patch = compare["patch"].as_str().expect("a patch");
        assert!(
            patch.contains("+++ b/c.txt") && patch.contains("--- a/b.txt"),
            "the diff stays: {patch}"
        );
        assert_eq!(
            compare["commit"],
            Value::Null,
            "no single commit: {compare}"
        );

        let tip = many.first().expect("the imported commits");
        let long = get_json(address, &format!("{repo}/compare?from={added}&to={tip}")).await;
        let long_added = commit_ids(&long["added"]);
        assert_eq!(long_added.len(), 50, "a page of added commits: {long}");
        assert_eq!(
            long_added.first(),
            Some(&tip.as_str()),
            "newest first: {long}"
        );
        assert_eq!(
            commit_ids(&long["removed"]),
            [added.as_str(), base.as_str()],
            "the other side: {long}"
        );
        assert_eq!(long["more"], true, "the added list was cut: {long}");
    });
}

#[test]
fn short_commit_ids_resolve_to_one_commit() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let commits = imported_commits(&work, "main", 1000);
        git(&work, &["tag", "-a", "-m", "a release", "v1", "main"]);
        let tag = git(&work, &["rev-parse", "v1"]);
        git(&work, &["push", "--quiet", "origin", "main", "v1"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let resolve = |rev: &str| format!("/api/items/github/example-org/tool/resolve?rev={rev}");

        let head = commits.first().expect("the imported commits");
        let found = get_json(address, &resolve(&head[..12])).await;
        assert_eq!(found, json!({ "oid": head }), "a unique prefix");
        let upper = get_json(address, &resolve(&head[..12].to_ascii_uppercase())).await;
        assert_eq!(upper["oid"], head.as_str(), "upper-case hex");
        let full = get_json(address, &resolve(head)).await;
        assert_eq!(full["oid"], head.as_str(), "a full id");
        let peeled = get_json(address, &resolve(&tag[..12])).await;
        assert_eq!(
            peeled["oid"],
            head.as_str(),
            "an annotated tag's id names its commit"
        );

        let mut by_prefix: HashMap<&str, u32> = HashMap::new();
        for oid in &commits {
            *by_prefix.entry(&oid[..4]).or_default() += 1;
        }
        let shared = by_prefix
            .iter()
            .find(|(_, count)| **count > 1)
            .map(|(prefix, _)| *prefix)
            .expect("1000 commits share some 4-digit prefix");
        let ambiguous = reqwest::get(format!("http://{address}{}", resolve(shared)))
            .await
            .expect("the request");
        assert_eq!(ambiguous.status().as_u16(), 400, "an ambiguous prefix");
        let body: Value = ambiguous.json().await.expect("a JSON error");
        assert!(body["error"].is_string(), "the error shape: {body}");

        let objects = git(
            &harness.mirror("example-org/tool"),
            &[
                "cat-file",
                "--batch-all-objects",
                "--batch-check=%(objectname)",
            ],
        );
        let unknown = ["00000000", "11111111", "22222222", "33333333"]
            .into_iter()
            .find(|prefix| !objects.lines().any(|oid| oid.starts_with(prefix)))
            .expect("a prefix no object has");
        let missing = reqwest::get(format!("http://{address}{}", resolve(unknown)))
            .await
            .expect("the request");
        assert_eq!(missing.status().as_u16(), 404, "no commit has that prefix");
        let body: Value = missing.json().await.expect("a JSON error");
        assert!(body["error"].is_string(), "the error shape: {body}");

        for bad in ["zzzzzzz", "abc", &"a".repeat(41), "HEAD", "--all", "abcd~1"] {
            assert_eq!(
                status_of(address, &resolve(bad)).await,
                400,
                "{bad:?} isn't 4 to 40 hex digits"
            );
        }
    });
}

/// A connection of its own to the harness's database, to read and rewrite what the archiver
/// keeps there.
async fn raw_database(harness: &Harness) -> SqlitePool {
    let options = SqliteConnectOptions::new().filename(harness.data().join("mirrorwatch.db"));
    SqlitePool::connect_with(options)
        .await
        .expect("the database opens")
}

/// Takes the alerts table back to the schema before cards, as `user_version` 4 left it.
const ALERTS_BEFORE_CARDS: &str = "ALTER TABLE alerts DROP COLUMN severity;
     ALTER TABLE alerts DROP COLUMN title;
     ALTER TABLE alerts DROP COLUMN description;
     ALTER TABLE alerts DROP COLUMN fields;";

/// The statements that take `blobs` back to before it recorded copies in a bucket.
const BLOBS_BEFORE_CLOUD: &str = "ALTER TABLE blobs DROP COLUMN uploaded_at;
     ALTER TABLE blobs DROP COLUMN uploaded_size;
     ALTER TABLE blobs DROP COLUMN verified_at;";

/// The stored `forced` of each recorded change to `ref_name`, oldest first.
async fn stored_forced(pool: &SqlitePool, ref_name: &str) -> Vec<Option<bool>> {
    use sqlx::Row as _;

    let rows =
        sqlx::query("SELECT forced FROM git_ref_changes WHERE ref_name = ? ORDER BY snapshot")
            .bind(ref_name)
            .fetch_all(pool)
            .await
            .expect("the ref's changes");
    rows.iter()
        .map(|row| row.try_get("forced").expect("a forced column"))
        .collect()
}

/// The overview's item with `key`.
fn overview_item<'a>(overview: &'a Value, key: &str) -> &'a Value {
    overview["items"]
        .as_array()
        .expect("the items")
        .iter()
        .find(|item| item["key"] == key)
        .unwrap_or_else(|| panic!("the overview lists {key}: {overview}"))
}

/// Pushes a new commit with no history to `branch` upstream, as a force-push that rewrites it.
fn force_push_unrelated(work: &Path, branch: &str, content: &str) -> String {
    git(work, &["checkout", "--quiet", "--orphan", content]);
    let replacement = commit(work, "a.txt", content);
    git(
        work,
        &[
            "push",
            "--quiet",
            "--force",
            "origin",
            &format!("{content}:{branch}"),
        ],
    );
    replacement
}

#[test]
fn forced_is_stored_when_a_sync_keeps_a_move() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        commit(&work, "a.txt", "second version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        force_push_unrelated(&work, "main", "rewritten");
        harness.pass(REPO_LIST).await;

        let pool = raw_database(&harness).await;
        assert_eq!(
            stored_forced(&pool, "refs/heads/main").await,
            [Some(false), Some(false), Some(true)],
            "new, fast-forwarded, then force-pushed, each recorded by the sync that kept it"
        );
    });
}

#[test]
fn a_move_kept_before_forced_was_stored_is_marked_by_the_next_pass() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        force_push_unrelated(&work, "main", "rewritten");
        drop(harness.pass(REPO_LIST).await);

        let pool = raw_database(&harness).await;
        sqlx::raw_sql(AssertSqlSafe(format!(
            "{BLOBS_BEFORE_CLOUD}
             {ALERTS_BEFORE_CARDS}
             DROP INDEX git_ref_changes_forced;
             ALTER TABLE git_ref_changes DROP COLUMN forced;
             ALTER TABLE items DROP COLUMN git_bytes;
             ALTER TABLE items DROP COLUMN failing_since;
             PRAGMA user_version = 2;"
        )))
        .execute(&pool)
        .await
        .expect("the database goes back to the schema before forced");
        let sent_before = harness.fake().posts.len();
        drop(Database::open(&harness.data().join("mirrorwatch.db")).await);
        assert_eq!(
            stored_forced(&pool, "refs/heads/main").await,
            [Some(false), None],
            "the migration marks the new ref and leaves the move for git"
        );

        harness.pass(REPO_LIST).await;
        assert_eq!(
            stored_forced(&pool, "refs/heads/main").await,
            [Some(false), Some(true)],
            "a pass with nothing new upstream fills in the move"
        );
        assert_eq!(
            harness.fake().posts.len(),
            sent_before,
            "filling in an old move doesn't alert: {:?}",
            harness.fake().discord
        );
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let detail = get_json(address, "/api/items/github/example-org/tool").await;
        assert_eq!(
            ref_change(&detail, 0, "refs/heads/main")["forced"],
            true,
            "the item page shows the stored value: {detail}"
        );
    });
}

#[test]
fn the_overview_names_the_newest_rewrite_of_history() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        git(&work, &["branch", "feature"]);
        git(&work, &["push", "--quiet", "origin", "main", "feature"]);
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let key = "github:example-org/tool";
        let rewritten = async || {
            let overview = get_json(address, "/api/overview").await;
            overview_item(&overview, key)
                .get("rewritten")
                .cloned()
                .unwrap_or_else(|| panic!("the overview's {key} says rewritten: {overview}"))
        };
        let second = commit(&work, "a.txt", "second version");
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        assert_eq!(
            rewritten().await,
            Value::Null,
            "new refs and a fast-forward rewrite nothing"
        );

        force_push_unrelated(&work, "feature", "feature-rewritten");
        harness.pass(REPO_LIST).await;
        assert_eq!(
            rewritten().await["ref"],
            "refs/heads/feature",
            "the one force-push"
        );
        let replacement = force_push_unrelated(&work, "main", "main-rewritten");
        harness.pass(REPO_LIST).await;
        let detail = get_json(address, "/api/items/github/example-org/tool").await;
        let snapshot = detail["snapshots"][0]["name"].as_str().expect("a name");
        let taken_at = detail["snapshots"][0]["taken_at"].as_str().expect("a time");
        assert_eq!(
            rewritten().await,
            json!({
                "ref": "refs/heads/main",
                "from": second,
                "to": replacement,
                "snapshot": snapshot,
                "at": taken_at,
            }),
            "the newest of two force-pushes"
        );
    });
}

#[test]
fn git_bytes_measure_each_mirror_after_every_check() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let watchlist = format!("{REPO_LIST}{MODEL_LIST}");
        harness.pass(&watchlist).await;
        let Dashboard { address, .. } = harness.dashboard(&watchlist, None).await;

        let overview = get_json(address, "/api/overview").await;
        let repo_bytes = overview_item(&overview, "github:example-org/tool")["git_bytes"]
            .as_u64()
            .expect("a byte count");
        assert!(repo_bytes > 0, "the mirror takes room: {overview}");
        assert_eq!(
            overview_item(&overview, "huggingface:example-lab/tiny")["git_bytes"],
            0,
            "a model has no mirror: {overview}"
        );

        let pool = raw_database(&harness).await;
        sqlx::query("UPDATE items SET git_bytes = 0")
            .execute(&pool)
            .await
            .expect("the sizes are cleared");
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        harness.pass(&watchlist).await;
        let overview = get_json(address, "/api/overview").await;
        assert_eq!(
            overview_item(&overview, "github:example-org/tool")["git_bytes"],
            repo_bytes,
            "measured again after a failed check, with nothing fetched: {overview}"
        );
    });
}

const TWO_REPOS: &str = "[[github]]\nrepo = \"example-org/tool\"\nreleases = false\n\
                         [[github]]\nrepo = \"example-org/other\"\nreleases = false\n";

/// The status of `POST {path}` with a JSON body and the `headers` named: `csrf` for
/// `X-Mirrorwatch: 1`, `json` for the JSON content type.
async fn post_status(address: SocketAddr, path: &str, headers: &[&str]) -> u16 {
    let mut request = Client::new()
        .post(format!("http://{address}{path}"))
        .body("{}");
    for header in headers {
        request = match *header {
            "csrf" => request.header("x-mirrorwatch", "1"),
            "json" => request.header("content-type", "application/json"),
            other => panic!("no header {other:?}"),
        };
    }
    request.send().await.expect("the request").status().as_u16()
}

/// Polls `GET {path}` every 50 ms until `done` holds for its JSON, for at most 30 seconds.
async fn wait_for(address: SocketAddr, path: &str, what: &str, done: impl Fn(&Value) -> bool) {
    for _ in 0..600 {
        if done(&get_json(address, path).await) {
            return;
        }
        time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "{what} didn't happen within 30 seconds: {}",
        get_json(address, path).await
    );
}

#[test]
fn a_requested_check_runs_between_passes_without_moving_the_next() {
    block_on(async {
        let harness = Harness::start().await;
        for repo in ["example-org/tool", "example-org/other"] {
            harness
                .fake()
                .repos
                .insert(repo.to_owned(), available(repo));
            let work = upstream_repo(&harness, repo);
            commit(&work, "a.txt", "content");
            git(&work, &["push", "--quiet", "origin", "main"]);
        }
        let wake = Arc::new(Notify::new());
        let checks = Arc::new(CheckRequests::new());
        let Dashboard {
            address,
            config_path,
        } = harness
            .dashboard_with(
                TWO_REPOS,
                None,
                wake.clone(),
                checks.clone(),
                Secrets::default(),
            )
            .await;
        let database = Database::open(&harness.data().join("mirrorwatch.db"))
            .await
            .expect("the database opens");
        let secrets = Secrets {
            discord_webhook_url: Some(format!("http://{}/discord", harness.address)),
            ..Secrets::default()
        };
        let service = pin!(service::passes(
            &config_path,
            harness.config(TWO_REPOS),
            &secrets,
            &database,
            &wake,
            &checks,
        ));
        let requests = pin!(async {
            wait_for(address, "/api/overview", "the first pass", |overview| {
                overview["next_pass_at"].is_string()
            })
            .await;
            let old = "2000-01-01T00:00:00Z";
            sqlx::query("UPDATE items SET last_checked_at = ?")
                .bind(old)
                .execute(&raw_database(&harness).await)
                .await
                .expect("the check times are set back");
            let before = get_json(address, "/api/overview").await;

            let tool = "/api/items/github/example-org/tool";
            let status = post_status(address, &format!("{tool}/check"), &["csrf", "json"]).await;
            assert_eq!(status, 202, "a check of a watched item is accepted");
            wait_for(address, tool, "the requested check", |item| {
                item["last_checked_at"] != old
            })
            .await;

            let after = get_json(address, "/api/overview").await;
            assert_eq!(
                overview_item(&after, "github:example-org/other")["last_checked_at"],
                old,
                "only the requested item was checked: {after}"
            );
            assert_eq!(
                after["next_pass_at"], before["next_pass_at"],
                "the next pass keeps its time"
            );
            assert_eq!(
                after["last_pass"], before["last_pass"],
                "a check of one item isn't recorded as a pass"
            );
        });
        if let Either::Left((result, _)) = future::select(service, requests).await {
            panic!("the pass loop stopped: {result:?}");
        }
    });
}

#[test]
fn a_requested_check_moves_its_time_even_within_the_same_second() {
    block_on(async {
        let harness = Harness::start().await;
        let repo = "example-org/tool";
        harness
            .fake()
            .repos
            .insert(repo.to_owned(), available(repo));
        let work = upstream_repo(&harness, repo);
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let database = harness.pass(REPO_LIST).await;
        let archiver = Archiver::try_new(
            harness.config(REPO_LIST),
            &Secrets::default(),
            database.clone(),
        )
        .expect("the archiver starts");

        let key = "github:example-org/tool";
        for _ in 0..3 {
            let before = database.last_checked_at(key).await.expect("the time reads");
            archiver
                .check_now(
                    &BTreeMap::from([(key.to_owned(), 1)]),
                    &CheckRequests::new(),
                )
                .await
                .expect("the check runs");
            let after = database.last_checked_at(key).await.expect("the time reads");
            assert!(
                after > before,
                "whoever asked sees the check end: {before:?} then {after:?}"
            );
        }
    });
}

#[test]
fn a_check_publishes_its_time_only_with_its_outcome() {
    const WITH_RELEASES: &str = "[[github]]\nrepo = \"example-org/tool\"\nreleases = true\n";
    block_on(async {
        let harness = Harness::start().await;
        let repo = "example-org/tool";
        harness
            .fake()
            .repos
            .insert(repo.to_owned(), available(repo));
        let work = upstream_repo(&harness, repo);
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let database = harness.pass(WITH_RELEASES).await;
        let archiver = Archiver::try_new(
            harness.config(WITH_RELEASES),
            &Secrets::default(),
            database.clone(),
        )
        .expect("the archiver starts");
        let key = "github:example-org/tool";
        let asked = BTreeMap::from([(key.to_owned(), 1)]);
        let checks = CheckRequests::new();
        let before = database.last_checked_at(key).await.expect("the time reads");

        let barrier = Arc::new(Barrier::new(2));
        {
            let mut fake = harness.fake();
            fake.releases_barrier = Some(barrier.clone());
            fake.releases
                .insert(repo.to_owned(), Reply::status(503, json!({})));
        }
        let (checked, during) = future::join(archiver.check_now(&asked, &checks), async {
            barrier.wait().await;
            time::sleep(Duration::from_millis(1100)).await;
            let during = database.last_checked_at(key).await.expect("the time reads");
            barrier.wait().await;
            during
        })
        .await;
        checked.expect("the check runs");
        assert_eq!(
            during, before,
            "no time yet: the commits are fetched, and the releases are still asked for"
        );
        let failed = database.last_checked_at(key).await.expect("the time reads");
        assert!(failed > before, "the failed check has ended");
        let state = database.item_state(key).await.expect("the item");
        assert_eq!(state.consecutive_failures, 1, "and its failure is there");

        harness.fake().repos.insert(
            repo.to_owned(),
            Reply::status(451, json!({"message": "Repository access blocked"})),
        );
        archiver
            .check_now(&asked, &checks)
            .await
            .expect("the check runs");
        let down = database.last_checked_at(key).await.expect("the time reads");
        assert!(
            down > failed,
            "a check that finds the item down has a time too"
        );
        let state = database.item_state(key).await.expect("the item");
        assert_eq!(state.consecutive_failures, 0, "and ends the failures");
    });
}

/// Asks for a check through the dashboard, and returns the request's number.
async fn ask_for_check(address: SocketAddr, item: &str) -> i64 {
    let answer: Value = Client::new()
        .post(format!("http://{address}{item}/check"))
        .header("x-mirrorwatch", "1")
        .json(&json!({}))
        .send()
        .await
        .expect("the request")
        .json()
        .await
        .expect("a JSON body");
    answer["request"].as_i64().expect("the request's number")
}

#[test]
fn a_request_is_answered_by_its_own_check_and_not_by_the_pass_it_met() {
    const WITH_RELEASES: &str = "[[github]]\nrepo = \"example-org/tool\"\nreleases = true\n";
    const ITEM: &str = "/api/items/github/example-org/tool";
    block_on(async {
        let harness = Harness::start().await;
        let repo = "example-org/tool";
        harness
            .fake()
            .repos
            .insert(repo.to_owned(), available(repo));
        let work = upstream_repo(&harness, repo);
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let checks = Arc::new(CheckRequests::new());
        let wake = Arc::new(Notify::new());
        let Dashboard { address, .. } = harness
            .dashboard_with(
                WITH_RELEASES,
                None,
                wake,
                checks.clone(),
                Secrets::default(),
            )
            .await;
        let database = harness.pass(WITH_RELEASES).await;
        let config = harness.config(WITH_RELEASES);
        let archiver =
            Archiver::try_new(config, &Secrets::default(), database).expect("the archiver starts");

        let barrier = Arc::new(Barrier::new(2));
        harness.fake().releases_barrier = Some(barrier.clone());
        let (pass, first) = future::join(archiver.run_pass(&checks), async {
            barrier.wait().await;
            let request = ask_for_check(address, ITEM).await;
            barrier.wait().await;
            request
        })
        .await;
        pass.expect("the pass runs");
        let item = get_json(address, ITEM).await;
        assert_eq!(item["consecutive_failures"], 0, "the pass worked");
        assert_eq!(
            item["requested_checks"],
            json!([]),
            "but it had reached the item before anyone asked"
        );

        {
            let mut fake = harness.fake();
            fake.releases_barrier = None;
            fake.releases
                .insert(repo.to_owned(), Reply::status(503, json!({})));
        }
        let requested = checks.take_all().await;
        archiver
            .check_now(&requested, &checks)
            .await
            .expect("the check runs");
        let failed = json!({
            "request": first,
            "availability": "available",
            "consecutive_failures": 1,
            "recovered": false,
            "copied": false,
        });
        let item = get_json(address, ITEM).await;
        assert_eq!(
            item["requested_checks"],
            json!([failed]),
            "its own check failed"
        );

        harness.fake().releases.clear();
        commit(&work, "b.txt", "more");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let second = ask_for_check(address, ITEM).await;
        assert!(second > first, "a later request has a larger number");
        archiver
            .run_pass(&checks)
            .await
            .expect("a pass that covers the request runs");
        let worked = json!({
            "request": second,
            "availability": "available",
            "consecutive_failures": 0,
            "recovered": true,
            "copied": true,
        });
        let item = get_json(address, ITEM).await;
        assert_eq!(
            item["requested_checks"],
            json!([failed, worked]),
            "a newer check doesn't hide how the first one ended"
        );
        assert_eq!(
            item["newest_snapshot"], item["snapshots"][0]["name"],
            "the summary names the newest snapshot"
        );
    });
}

#[test]
fn only_an_item_on_the_watchlist_can_be_checked() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let headers = ["csrf", "json"];

        assert_eq!(
            post_status(
                address,
                "/api/items/github/example-org/tool/check",
                &headers
            )
            .await,
            202,
            "a watched repository"
        );
        assert_eq!(
            post_status(
                address,
                "/api/items/github/example-org/unknown/check",
                &headers
            )
            .await,
            404,
            "a repository not on the watchlist"
        );
        assert_eq!(
            post_status(
                address,
                "/api/items/huggingface/example-org/tool/check",
                &headers
            )
            .await,
            404,
            "the right name with the wrong kind"
        );
        assert_eq!(
            post_status(
                address,
                "/api/items/gitlab/example-org/tool/check",
                &headers
            )
            .await,
            400,
            "no such kind"
        );
    });
}

#[test]
fn a_check_request_needs_the_csrf_header_and_a_json_body() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let check = "/api/items/github/example-org/tool/check";

        assert_eq!(
            post_status(address, check, &["json"]).await,
            403,
            "no CSRF header"
        );
        assert_eq!(
            post_status(address, check, &["csrf"]).await,
            403,
            "no JSON content type"
        );
        assert_eq!(
            post_status(address, check, &["csrf", "json"]).await,
            202,
            "both"
        );
    });
}

#[test]
fn a_pass_covers_the_checks_requested_for_its_items() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "content");
        git(&work, &["push", "--quiet", "origin", "main"]);
        let checks = CheckRequests::new();
        checks.request("github:example-org/tool").await;
        checks.request("github:example-org/elsewhere").await;

        harness.pass_checking(REPO_LIST, None, &checks).await;
        assert_eq!(
            checks.take_all().await.into_keys().collect::<Vec<_>>(),
            ["github:example-org/elsewhere"],
            "the pass checked the item it was asked to, so only the other request waits"
        );
    });
}

/// Fills the fake API with names in every state the lookup tells apart.
fn lookup_names(fake: &mut Fake) {
    fake.repos
        .insert("lab/both".to_owned(), available("lab/both"));
    fake.models
        .insert("lab/both".to_owned(), Reply::ok(json!({"id": "lab/both"})));
    fake.repos.insert(
        "lab/blocked".to_owned(),
        Reply::status(
            451,
            json!({"message": "Repository access blocked",
                   "block": {"reason": "dmca", "html_url": "https://example.invalid/notice"}}),
        ),
    );
    fake.models.insert(
        "lab/disabled".to_owned(),
        Reply::ok(json!({"id": "lab/disabled", "disabled": true})),
    );
    fake.models.insert(
        "lab/refused".to_owned(),
        Reply {
            error_message: Some("Access to this resource is disabled.".to_owned()),
            ..Reply::status(403, json!({"error": "disabled"}))
        },
    );
    fake.repos.insert(
        "lab/flaky".to_owned(),
        Reply::status(502, json!({"message": "Bad Gateway"})),
    );
    fake.models.insert(
        "lab/flaky".to_owned(),
        Reply::status(503, json!({"error": "unavailable"})),
    );
}

#[test]
fn lookup_says_where_a_name_exists() {
    block_on(async {
        let harness = Harness::start().await;
        lookup_names(&mut harness.fake());
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let lookup =
            async |name: &str| get_json(address, &format!("/api/lookup?name={name}")).await;

        for (name, expected, what) in [
            ("lab/both", ["found", "found"], "on both sites"),
            (
                "lab/blocked",
                ["found", "missing"],
                "a repository blocked by a 451",
            ),
            (
                "lab/disabled",
                ["missing", "found"],
                "a model the Hub disabled",
            ),
            (
                "lab/refused",
                ["missing", "found"],
                "a 403 that says disabled",
            ),
            (
                "lab/nowhere",
                ["missing", "missing"],
                "a 404 and the Hub's 401",
            ),
            ("lab/flaky", ["unknown", "unknown"], "5xx answers"),
        ] {
            let answer = lookup(name).await;
            assert_eq!(
                answer,
                json!({"github": expected[0], "huggingface": expected[1]}),
                "{what}"
            );
        }
        for bad in ["nope", "a/b/c", "../x", "a%20b/c"] {
            assert_eq!(
                status_of(address, &format!("/api/lookup?name={bad}")).await,
                400,
                "{bad:?} isn't owner/name"
            );
        }
    });
}

#[test]
fn lookup_asks_the_hub_again_without_a_rejected_token() {
    block_on(async {
        let harness = Harness::start().await;
        {
            let mut fake = harness.fake();
            lookup_names(&mut fake);
            fake.rejects_tokens = true;
        }
        let secrets = Secrets {
            huggingface_token: Some("hf_rejected".to_owned()),
            ..Secrets::default()
        };
        let Dashboard { address, .. } = harness
            .dashboard_with(REPO_LIST, None, Arc::default(), Arc::default(), secrets)
            .await;

        let found = get_json(address, "/api/lookup?name=lab/both").await;
        assert_eq!(
            found["huggingface"], "found",
            "a model that answers without the token exists: {found}"
        );
        let missing = get_json(address, "/api/lookup?name=lab/nowhere").await;
        assert_eq!(
            missing["huggingface"], "missing",
            "401 with and without the token: {missing}"
        );
        assert_eq!(
            harness.fake().model_requests,
            4,
            "each name was asked twice, with the token and without"
        );
    });
}

#[test]
fn lookup_remembers_definite_answers_only() {
    block_on(async {
        let harness = Harness::start().await;
        lookup_names(&mut harness.fake());
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let requests = || {
            let fake = harness.fake();
            [fake.repo_requests, fake.model_requests]
        };

        get_json(address, "/api/lookup?name=lab/both").await;
        assert_eq!(requests(), [1, 1], "one request to each site");
        let again = get_json(address, "/api/lookup?name=lab/both").await;
        assert_eq!(requests(), [1, 1], "the second lookup asks neither site");
        assert_eq!(
            again,
            json!({"github": "found", "huggingface": "found"}),
            "the remembered answer"
        );

        get_json(address, "/api/lookup?name=lab/flaky").await;
        get_json(address, "/api/lookup?name=lab/flaky").await;
        assert_eq!(requests(), [3, 3], "an unknown answer is asked again");
    });
}

/// The entries of a `.tar`, by path, with their bytes.
fn tar_entries(bytes: &[u8]) -> Vec<TarFile> {
    use std::io::Read as _;

    let mut archive = Archive::new(bytes);
    let mut files = Vec::new();
    for entry in archive.entries().expect("a tar") {
        let mut entry = entry.expect("an entry");
        let path = entry
            .path()
            .expect("a path")
            .to_str()
            .expect("UTF-8")
            .to_owned();
        let mut content = Vec::new();
        entry.read_to_end(&mut content).expect("the entry's bytes");
        files.push(TarFile { path, content });
    }
    files
}

/// One file read back from a `.tar`.
#[derive(Debug, PartialEq, Eq)]
struct TarFile {
    path: String,
    content: Vec<u8>,
}

/// Whether `GET {path}` breaks instead of ending cleanly. When the archive fails within its
/// first chunk, the server can close the connection before the response's head is written, so
/// the request itself fails; later, the body does.
async fn download_breaks(address: SocketAddr, path: &str) -> bool {
    match reqwest::get(format!("http://{address}{path}")).await {
        Err(_) => true,
        Ok(response) => response.bytes().await.is_err(),
    }
}

/// `GET {path}`, with its `Content-Disposition` and its body, or the error reading the body.
async fn get_download(address: SocketAddr, path: &str) -> Download {
    let response = reqwest::get(format!("http://{address}{path}"))
        .await
        .expect("the request");
    assert!(
        response.status().is_success(),
        "GET {path} answered {}",
        response.status()
    );
    let disposition = response
        .headers()
        .get(header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    Download {
        disposition,
        body: response.bytes().await.map(|bytes| bytes.to_vec()),
    }
}

/// A download's header and body.
#[derive(Debug)]
struct Download {
    disposition: String,
    body: reqwest::Result<Vec<u8>>,
}

#[test]
fn a_release_downloads_as_a_tar_of_its_kept_files() {
    block_on(async {
        let harness = Harness::start().await;
        let text = b"release notes, repeated so zstd shrinks them. ".repeat(400);
        let binary: Vec<u8> = (0..625_u32)
            .flat_map(|index| Sha256::digest(index.to_le_bytes()))
            .collect();
        let address = harness.address;
        let asset = |id: u32, name: &str, content: &[u8]| {
            json!({
                "id": id, "name": name, "size": content.len(), "state": "uploaded",
                "digest": format!("sha256:{}", sha256_hex(content)),
                "browser_download_url": format!("http://{address}/assets/{name}")
            })
        };
        let page = json!([{
            "id": 7, "tag_name": "v1.0.0", "name": "Version 1", "body": null, "draft": false,
            "prerelease": false, "published_at": "2026-11-30T12:00:00Z",
            "assets": [asset(70, "notes.txt", &text), asset(71, "tool-linux.bin", &binary)]
        }]);
        {
            let mut fake = harness.fake();
            fake.repos
                .insert("example-org/tool".to_owned(), available("example-org/tool"));
            fake.releases
                .insert("example-org/tool".to_owned(), Reply::ok(page));
            fake.assets.insert("notes.txt".to_owned(), text.clone());
            fake.assets
                .insert("tool-linux.bin".to_owned(), binary.clone());
        }
        upstream_repo(&harness, "example-org/tool");
        let watchlist = "[[github]]\nrepo = \"example-org/tool\"\n";
        harness.pass(watchlist).await;
        let Dashboard { address, .. } = harness.dashboard(watchlist, None).await;
        let repo = "/api/items/github/example-org/tool";
        let detail = get_json(address, repo).await;
        let compressed: Vec<&Value> = detail["releases"][0]["assets"]
            .as_array()
            .expect("the assets")
            .iter()
            .map(|asset| &asset["compressed"])
            .collect();
        assert_eq!(
            compressed,
            [&json!(true), &json!(false)],
            "the notes are stored compressed and the binary isn't: {detail}"
        );

        let download = get_download(address, &format!("{repo}/releases/7/archive")).await;
        assert!(
            download
                .disposition
                .contains("filename=\"tool-v1.0.0.tar\""),
            "named after the repository and the tag: {}",
            download.disposition
        );
        let body = download.body.expect("the whole archive");
        assert_eq!(
            tar_entries(&body),
            [
                TarFile {
                    path: "notes.txt".to_owned(),
                    content: text,
                },
                TarFile {
                    path: "tool-linux.bin".to_owned(),
                    content: binary.clone(),
                },
            ],
            "each kept file under its name, decompressed"
        );

        let stored = BlobStore::new(&harness.data(), 3)
            .find(Sha256Digest::from_hex(&sha256_hex(&binary)).expect("a digest"))
            .expect("the binary is stored");
        let half = binary.get(..binary.len() / 2).expect("half the binary");
        fs::write(&stored.path, half).expect("the stored file is cut short");
        assert!(
            download_breaks(address, &format!("{repo}/releases/7/archive")).await,
            "a stored file shorter than recorded breaks the download rather than ending it short"
        );
    });
}

/// Keeps one revision of `example-lab/tiny` with a weights file and a config, and returns the
/// harness, the revision, and the two files' bytes.
async fn kept_model() -> KeptModel {
    let harness = Harness::start().await;
    let weights = vec![7_u8; 4096];
    let config = b"{\"layers\": 2}".to_vec();
    let revision = "1111111111111111111111111111111111111111";
    {
        let mut fake = harness.fake();
        fake.models.insert(
            "example-lab/tiny".to_owned(),
            Reply::ok(model_listing(revision, &weights, &config)),
        );
        fake.files.insert(
            format!("example-lab/tiny/{revision}/weights/model.safetensors"),
            weights.clone(),
        );
        fake.files.insert(
            format!("example-lab/tiny/{revision}/config.json"),
            config.clone(),
        );
    }
    harness.pass(MODEL_LIST).await;
    KeptModel {
        harness,
        revision,
        weights,
        config,
    }
}

/// What [`kept_model`] kept.
struct KeptModel {
    harness: Harness,
    revision: &'static str,
    weights: Vec<u8>,
    config: Vec<u8>,
}

#[test]
fn a_model_revision_downloads_as_a_tar_at_its_paths() {
    block_on(async {
        let KeptModel {
            harness,
            revision,
            weights,
            config,
        } = kept_model().await;
        let Dashboard { address, .. } = harness.dashboard(MODEL_LIST, None).await;

        let download = get_download(
            address,
            &format!("/api/items/huggingface/example-lab/tiny/revisions/{revision}/archive"),
        )
        .await;
        assert!(
            download
                .disposition
                .contains("filename=\"tiny-1111111.tar\""),
            "named after the model and the short revision: {}",
            download.disposition
        );
        assert_eq!(
            tar_entries(&download.body.expect("the whole archive")),
            [
                TarFile {
                    path: "config.json".to_owned(),
                    content: config,
                },
                TarFile {
                    path: "weights/model.safetensors".to_owned(),
                    content: weights,
                },
            ],
            "each file at its path in the repository"
        );
    });
}

#[test]
fn unknown_releases_and_revisions_are_not_found() {
    block_on(async {
        let KeptModel { harness, .. } = kept_model().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        upstream_repo(&harness, "example-org/tool");
        let watchlist = format!("{REPO_LIST}{MODEL_LIST}");
        harness.pass(&watchlist).await;
        let Dashboard { address, .. } = harness.dashboard(&watchlist, None).await;
        let revision = "1111111111111111111111111111111111111111";

        for (path, status, what) in [
            (
                "/api/items/github/example-org/tool/releases/999/archive".to_owned(),
                404,
                "no such release",
            ),
            (
                "/api/items/github/example-org/other/releases/7/archive".to_owned(),
                404,
                "a repository never watched",
            ),
            (
                "/api/items/github/example-org/tool/releases/v1/archive".to_owned(),
                400,
                "a release id that isn't a number",
            ),
            (
                "/api/items/huggingface/example-lab/tiny/revisions/2222222/archive".to_owned(),
                404,
                "no such revision",
            ),
            (
                format!("/api/items/huggingface/example-lab/other/revisions/{revision}/archive"),
                404,
                "a model never watched",
            ),
        ] {
            assert_eq!(status_of(address, &path).await, status, "{what}");
        }
        assert_eq!(
            status_of(
                address,
                &format!("/api/items/huggingface/example-lab/tiny/revisions/{revision}/archive")
            )
            .await,
            200,
            "the kept revision"
        );
    });
}

#[test]
fn a_model_path_that_could_escape_is_left_out_of_the_tar() {
    block_on(async {
        let KeptModel {
            harness,
            revision,
            config,
            ..
        } = kept_model().await;
        let pool = raw_database(&harness).await;
        for path in [
            "../escape.json",
            "/etc/escape.json",
            "a/../../escape.json",
            "C:\\escape",
        ] {
            sqlx::query(
                "INSERT INTO model_files (item_key, revision, path, size, sha256)
                 SELECT item_key, revision, ?, size, sha256 FROM model_files
                 WHERE path = 'config.json'",
            )
            .bind(path)
            .execute(&pool)
            .await
            .expect("an unsafe path is recorded");
        }
        let Dashboard { address, .. } = harness.dashboard(MODEL_LIST, None).await;

        let download = get_download(
            address,
            &format!("/api/items/huggingface/example-lab/tiny/revisions/{revision}/archive"),
        )
        .await;
        let body = download.body.expect("the whole archive");
        let paths: Vec<String> = tar_entries(&body)
            .into_iter()
            .map(|file| file.path)
            .collect();
        assert_eq!(
            paths,
            ["config.json", "weights/model.safetensors"],
            "only the safe paths"
        );
        let unpacked = harness.dir.path().join("unpacked");
        fs::create_dir_all(&unpacked).expect("a directory to unpack into");
        Archive::new(body.as_slice())
            .unpack(&unpacked)
            .expect("the archive unpacks");
        assert_eq!(
            fs::read(unpacked.join("config.json")).expect("the config"),
            config,
            "the safe file unpacked"
        );
        assert!(
            !harness.dir.path().join("escape.json").exists(),
            "nothing landed outside the directory"
        );
    });
}

#[test]
fn failing_since_marks_the_start_of_a_run_of_failures() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        harness.pass(REPO_LIST).await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let key = "github:example-org/tool";
        let item = async || {
            let overview = get_json(address, "/api/overview").await;
            overview_item(&overview, key).clone()
        };

        let first = item().await;
        assert!(
            first["failing_since"].is_string(),
            "the first failure starts the run: {first}"
        );
        assert_eq!(
            first["failing_since"], first["last_checked_at"],
            "at the failed check's time"
        );

        let start = "2000-01-01T00:00:00Z";
        sqlx::query("UPDATE items SET failing_since = ?")
            .bind(start)
            .execute(&raw_database(&harness).await)
            .await
            .expect("the start is set back");
        harness.pass(REPO_LIST).await;
        let second = item().await;
        assert_eq!(
            second["consecutive_failures"], 2,
            "a second failure: {second}"
        );
        assert_eq!(
            second["failing_since"], start,
            "a failure that continues the run keeps its start"
        );

        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        upstream_repo(&harness, "example-org/tool");
        harness.pass(REPO_LIST).await;
        let recovered = item().await;
        assert_eq!(
            recovered.get("failing_since"),
            Some(&Value::Null),
            "a success ends the run: {recovered}"
        );

        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        harness.pass(REPO_LIST).await;
        assert!(
            item().await["failing_since"].is_string(),
            "a new run starts"
        );
        harness.fake().repos.remove("example-org/tool");
        harness.pass(REPO_LIST).await;
        let gone = item().await;
        assert_eq!(
            gone["availability"], "gone",
            "the repository is gone: {gone}"
        );
        assert_eq!(
            gone.get("failing_since"),
            Some(&Value::Null),
            "finding it down ends the run too: {gone}"
        );
    });
}

#[test]
fn a_failing_item_from_before_failing_since_starts_at_its_last_check() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        drop(harness.pass(REPO_LIST).await);
        let pool = raw_database(&harness).await;
        sqlx::raw_sql(AssertSqlSafe(format!(
            "{BLOBS_BEFORE_CLOUD}
             {ALERTS_BEFORE_CARDS}
             ALTER TABLE items DROP COLUMN failing_since;
             UPDATE items SET last_checked_at = '2026-01-02T03:04:05Z';
             PRAGMA user_version = 3;"
        )))
        .execute(&pool)
        .await
        .expect("the database goes back to the schema before failing_since");
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;

        let overview = get_json(address, "/api/overview").await;
        assert_eq!(
            overview_item(&overview, "github:example-org/tool")["failing_since"],
            "2026-01-02T03:04:05Z",
            "the migration gives a failing item its last check as the start: {overview}"
        );
    });
}

/// The snapshot names the database recorded for the item, oldest first.
async fn recorded_snapshots(harness: &Harness) -> Vec<String> {
    let pool = raw_database(harness).await;
    sqlx::query_scalar("SELECT DISTINCT snapshot FROM git_ref_changes ORDER BY snapshot")
        .fetch_all(&pool)
        .await
        .expect("the snapshots")
}

#[test]
fn a_force_push_alerts_once_with_its_refs_and_the_commits_it_dropped() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        let before = commit(&work, "a.txt", "second version");
        git(&work, &["branch", "feature"]);
        git(&work, &["push", "--quiet", "origin", "main", "feature"]);
        harness.pass(REPO_LIST).await;
        assert!(
            harness.fake().posts.is_empty(),
            "the first copy of a repository isn't a force-push"
        );

        let after = force_push_unrelated(&work, "main", "rewritten");
        harness.pass(REPO_LIST).await;
        harness.pass(REPO_LIST).await;

        let posts = harness.fake().posts.clone();
        assert_eq!(posts.len(), 1, "one alert for one force-push: {posts:?}");
        let text = harness.fake().discord[0].clone();
        assert!(
            text.contains("### example-org/tool was force-pushed"),
            "the title names the item: {text}"
        );
        let field = format!(
            "**main** `{}` → `{}` · 2 commits dropped",
            &before[..7],
            &after[..7]
        );
        assert!(
            text.contains(&field),
            "a field for the ref, with what it dropped: {text}"
        );
        assert!(
            !text.contains("**feature**"),
            "a ref that didn't move isn't listed: {text}"
        );
        let first_snapshot = recorded_snapshots(&harness).await[0].clone();
        assert!(
            text.contains(&first_snapshot),
            "it names the snapshot that keeps the old history, {first_snapshot}: {text}"
        );
        assert!(
            text.contains("[example-org/tool](https://github.com/example-org/tool)")
                || text.contains("(https://github.com/example-org/tool)"),
            "it links the upstream page: {text}"
        );
        let card = &posts[0].body;
        assert_eq!(
            card["components"][0]["accent_color"], 0xf5_9e_0b,
            "a warning's amber: {card}"
        );
        assert_eq!(
            posts[0].query, "thread_id=7&wait=true&with_components=true",
            "the webhook's own query stays, and Components V2's is added"
        );
    });
}

#[test]
fn fast_forwards_new_and_deleted_refs_do_not_alert() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        commit(&work, "a.txt", "first version");
        git(&work, &["branch", "feature"]);
        git(&work, &["tag", "-a", "-m", "release one", "v1"]);
        git(
            &work,
            &["push", "--quiet", "origin", "main", "feature", "v1"],
        );
        harness.pass(REPO_LIST).await;

        commit(&work, "a.txt", "second version");
        git(&work, &["branch", "topic"]);
        git(&work, &["tag", "v2"]);
        git(&work, &["push", "--quiet", "origin", "main", "topic", "v2"]);
        git(
            &work,
            &["push", "--quiet", "origin", "--delete", "feature", "v1"],
        );
        harness.pass(REPO_LIST).await;

        assert_eq!(
            recorded_snapshots(&harness).await.len(),
            2,
            "the second pass kept the changes"
        );
        let posts = harness.fake().posts.clone();
        assert!(
            posts.is_empty(),
            "a fast-forward, new refs and deleted refs aren't force-pushes: {posts:?}"
        );
    });
}

#[test]
fn a_tag_moved_off_its_history_alerts_as_a_moved_tag() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        let tagged = commit(&work, "a.txt", "first version");
        git(&work, &["tag", "v1"]);
        git(&work, &["push", "--quiet", "origin", "main", "v1"]);
        harness.pass(REPO_LIST).await;

        git(&work, &["checkout", "--quiet", "--orphan", "elsewhere"]);
        let moved = commit(&work, "b.txt", "unrelated");
        git(&work, &["tag", "-f", "v1"]);
        git(&work, &["push", "--quiet", "--force", "origin", "v1"]);
        harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 1, "one alert: {sent:?}");
        assert!(
            sent[0].contains("### A tag on example-org/tool moved"),
            "only a tag moved: {}",
            sent[0]
        );
        let field = format!(
            "**v1** `{}` → `{}` · 1 commit dropped",
            &tagged[..7],
            &moved[..7]
        );
        assert!(sent[0].contains(&field), "the tag's field: {}", sent[0]);
    });
}

#[test]
fn the_dropped_count_stops_at_fifty() {
    block_on(async {
        let harness = Harness::start().await;
        harness
            .fake()
            .repos
            .insert("example-org/tool".to_owned(), available("example-org/tool"));
        let work = upstream_repo(&harness, "example-org/tool");
        imported_commits(&work, "main", 60);
        git(&work, &["push", "--quiet", "origin", "main"]);
        harness.pass(REPO_LIST).await;
        force_push_unrelated(&work, "main", "rewritten");
        harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 1, "one alert: {sent:?}");
        assert!(
            sent[0].contains("· 50+ commits dropped"),
            "the count is capped: {}",
            sent[0]
        );
    });
}

#[test]
fn an_alert_queued_before_cards_still_delivers_as_a_card() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        drop(harness.pass(REPO_LIST).await);
        let message = "**github:example-org/tool** was taken down. Reason: dmca.";
        let pool = raw_database(&harness).await;
        sqlx::raw_sql(AssertSqlSafe(format!(
            "{BLOBS_BEFORE_CLOUD}
             {ALERTS_BEFORE_CARDS}
             PRAGMA user_version = 4;
             INSERT INTO alerts (item_key, created_at, message)
             VALUES ('github:example-org/tool', '2026-12-01T18:46:46Z', '{message}');"
        )))
        .execute(&pool)
        .await
        .expect("an alert from before cards");
        harness.pass(REPO_LIST).await;

        let posts = harness.fake().posts.clone();
        assert_eq!(posts.len(), 1, "the old alert is sent: {posts:?}");
        let text = harness.fake().discord[0].clone();
        assert_eq!(
            text,
            format!("### example-org/tool\n{message}\n-# mirrorwatch · <t:1796150806:f>"),
            "a card with the item's name as the title and the old message as the description"
        );
        assert_eq!(
            posts[0].body["components"][0]["accent_color"], 0x3b_82_f6,
            "with no severity recorded, it's info"
        );
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let alerts = get_json(address, "/api/alerts").await;
        let alert = &alerts["alerts"][0];
        assert_eq!(alert["message"], message, "the message as it was: {alerts}");
        assert_eq!(
            alert["card"],
            Value::Null,
            "no card for the dashboard: {alerts}"
        );
        assert!(
            alert["delivered_at"].is_string(),
            "marked delivered: {alerts}"
        );
    });
}

#[test]
fn a_refused_alert_stays_queued_for_the_next_try() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        let refused = Reply::status(400, json!({"message": "Invalid Form Body", "code": 50035}));
        harness
            .fake()
            .discord_replies
            .extend([refused.clone(), refused]);
        for _ in 0..3 {
            harness.pass(REPO_LIST).await;
        }
        assert!(
            harness.fake().discord.is_empty(),
            "the failure alert was refused"
        );
        assert_eq!(
            harness.fake().posts.len(),
            2,
            "a 400 isn't retried; the pass tries once after the item and once at its end"
        );

        harness.pass(REPO_LIST).await;
        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 1, "the next pass delivers it: {sent:?}");
        assert!(
            sent[0].contains("### example-org/tool failed 3 checks in a row"),
            "the queued card: {}",
            sent[0]
        );
        assert!(
            sent[0].contains("**Last error** `"),
            "the error as code: {}",
            sent[0]
        );
        assert!(
            sent[0].contains("**Failing since** <t:"),
            "the start of the run as a Discord time: {}",
            sent[0]
        );
    });
}

#[test]
fn a_refused_card_does_not_hold_back_the_alerts_after_it() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        drop(harness.pass(REPO_LIST).await);
        let pool = raw_database(&harness).await;
        sqlx::raw_sql(
            "INSERT INTO alerts (item_key, created_at, message)
             VALUES (NULL, '2026-12-01T18:46:46Z', 'first, refused'),
                    (NULL, '2026-12-01T18:46:47Z', 'second');",
        )
        .execute(&pool)
        .await
        .expect("two queued alerts");
        harness.fake().discord_replies.push(Reply::status(
            400,
            json!({"message": "Invalid Form Body", "code": 50035}),
        ));
        harness.pass(REPO_LIST).await;

        let sent = harness.fake().discord.clone();
        assert_eq!(sent.len(), 2, "both go out in the pass: {sent:?}");
        assert!(
            sent[0].contains("second"),
            "the second goes out after the first is refused: {sent:?}"
        );
        assert!(
            sent[1].contains("first, refused"),
            "the refused one stays queued and goes at the next try: {sent:?}"
        );
    });
}

#[test]
fn a_refusal_of_the_whole_webhook_holds_the_queue() {
    block_on(async {
        let harness = Harness::start().await;
        harness.fake().repos.insert(
            "example-org/tool".to_owned(),
            Reply::status(500, json!({"message": "boom"})),
        );
        drop(harness.pass(REPO_LIST).await);
        let pool = raw_database(&harness).await;
        sqlx::raw_sql(
            "INSERT INTO alerts (item_key, created_at, message)
             VALUES (NULL, '2026-12-01T18:46:46Z', 'first'),
                    (NULL, '2026-12-01T18:46:47Z', 'second');",
        )
        .execute(&pool)
        .await
        .expect("two queued alerts");
        let forum = Reply::status(
            400,
            json!({"message": "Webhooks posted to forum channels must have a thread_name or thread_id", "code": 220_001}),
        );
        harness
            .fake()
            .discord_replies
            .extend([forum.clone(), forum]);
        harness.pass(REPO_LIST).await;

        assert_eq!(
            harness.fake().posts.len(),
            2,
            "one post per try, not one per queued alert"
        );
        assert!(harness.fake().discord.is_empty(), "nothing was accepted");
    });
}

/// A webhook that records each wait instead of sleeping, and the waits it recorded.
struct Recording {
    webhook: DiscordWebhook,
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the test reads the waits the webhook's callback records"
        )
    )]
    waits: Arc<Mutex<Vec<Duration>>>,
}

/// A webhook at `url` that records each wait instead of sleeping.
fn recording_webhook(url: String) -> Recording {
    let waits: Arc<Mutex<Vec<Duration>>> = Arc::default();
    let recorded = waits.clone();
    let webhook = DiscordWebhook::new(Client::new(), url).with_wait(Box::new(move |wait| {
        recorded
            .lock()
            .expect("no test panics while holding the lock")
            .push(wait);
        Box::pin(future::ready(()))
    }));
    Recording { webhook, waits }
}

fn waits_of(waits: &Mutex<Vec<Duration>>) -> Vec<Duration> {
    waits
        .lock()
        .expect("no test panics while holding the lock")
        .clone()
}

#[test]
fn delivery_retries_server_errors_and_rate_limits() {
    block_on(async {
        let harness = Harness::start().await;
        let card = AlertCard::sample(Timestamp::from_unix(1_796_150_806).expect("a time"));
        let delivery = Delivery {
            card: &card,
            item_key: None,
            created_at: Timestamp::from_unix(1_796_150_806).expect("a time"),
        };
        let url = format!("http://{}/discord", harness.address);

        harness.fake().discord_replies.extend([
            Reply::status(503, json!({"message": "upstream"})),
            Reply::status(429, json!({"message": "slow down", "retry_after": 1.5})),
        ]);
        let Recording { webhook, waits } = recording_webhook(url.clone());
        webhook.send(delivery).await.expect("sent on the third try");
        assert_eq!(
            waits_of(&waits),
            [Duration::from_secs(2), Duration::from_millis(1500)],
            "2 s after a 503, then the wait the 429 asked for"
        );
        assert_eq!(harness.fake().posts.len(), 3, "three attempts");
        assert_eq!(harness.fake().discord.len(), 1, "one delivered");

        harness
            .fake()
            .discord_replies
            .extend((0..4).map(|_| Reply::status(502, json!({"message": "bad gateway"}))));
        let Recording { webhook, waits } = recording_webhook(url.clone());
        let error = webhook.send(delivery).await.expect_err("four 502s fail");
        assert_eq!(
            waits_of(&waits),
            [
                Duration::from_secs(2),
                Duration::from_secs(4),
                Duration::from_secs(8)
            ],
            "doubling waits, then no fifth attempt"
        );
        assert_eq!(
            format!("{error:#}"),
            "Discord answered 502 Bad Gateway: bad gateway",
            "the last answer"
        );

        harness
            .fake()
            .discord_replies
            .extend((0..2).map(|_| Reply::status(429, json!({"retry_after": 40}))));
        let Recording { webhook, waits } = recording_webhook(url.clone());
        let error = webhook.send(delivery).await.expect_err("too long a wait");
        assert_eq!(
            waits_of(&waits),
            [Duration::from_secs(40)],
            "a second 40 s wait would pass a minute in all"
        );
        assert!(format!("{error:#}").contains("429"), "{error:#}");

        let closed = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let nobody = closed.local_addr().expect("the bound address");
        drop(closed);
        let secret = format!("http://{nobody}/api/webhooks/1/secret-token");
        let Recording { webhook, waits } = recording_webhook(secret);
        let error = webhook.send(delivery).await.expect_err("nobody listens");
        assert_eq!(waits_of(&waits).len(), 3, "a network error is retried");
        let shown = format!("{error:#}");
        assert!(
            shown.starts_with("couldn't reach Discord") && !shown.contains("secret-token"),
            "the error leaves the webhook URL out: {shown}"
        );
    });
}

/// An answer's status and JSON.
#[derive(Debug, PartialEq)]
struct Answer {
    status: u16,
    body: Value,
}

/// `PUT {path}` with a JSON body and the `headers` named, as [`post_status`] takes them.
async fn put_json(address: SocketAddr, path: &str, body: &Value, headers: &[&str]) -> Answer {
    let mut request = Client::new()
        .put(format!("http://{address}{path}"))
        .body(body.to_string());
    for header in headers {
        request = match *header {
            "csrf" => request.header("x-mirrorwatch", "1"),
            "json" => request.header("content-type", "application/json"),
            other => panic!("no header {other:?}"),
        };
    }
    let response = request.send().await.expect("the request");
    let status = response.status().as_u16();
    Answer {
        status,
        body: response.json().await.expect("a JSON answer"),
    }
}

/// A 200 answer of `body`.
fn ok(body: Value) -> Answer {
    Answer { status: 200, body }
}

#[test]
fn the_seen_marker_is_shared_and_only_moves_forward() {
    block_on(async {
        let harness = Harness::start().await;
        let Dashboard { address, .. } = harness.dashboard(REPO_LIST, None).await;
        let database = Database::open(&harness.data().join("mirrorwatch.db"))
            .await
            .expect("the database opens");
        let now = Timestamp::from_unix(1_796_150_806).expect("a time");
        for _ in 0..3 {
            database
                .queue_alert(None, &AlertCard::sample(now), now)
                .await
                .expect("an alert");
        }
        let alerts = get_json(address, "/api/alerts").await;
        assert_eq!(alerts["seen_through"], 0, "nothing seen yet: {alerts}");
        assert_eq!(
            alerts["alerts"][0]["card"]["fields"][1]["value"],
            json!([{"type": "time", "at": "2026-12-01T18:46:46Z"}]),
            "a time reaches the dashboard as RFC 3339, not Discord markup: {alerts}"
        );
        assert_eq!(
            alerts["alerts"][0]["card"]["severity"], "info",
            "the severity: {alerts}"
        );

        let seen = "/api/alerts/seen";
        let both = ["csrf", "json"];
        assert_eq!(
            put_json(address, seen, &json!({"through": 2}), &both).await,
            ok(json!({"seen_through": 2})),
            "forward"
        );
        assert_eq!(
            put_json(address, seen, &json!({"through": 1}), &both).await,
            ok(json!({"seen_through": 2})),
            "never back"
        );
        assert_eq!(
            put_json(address, seen, &json!({"through": 3}), &["json"])
                .await
                .status,
            403,
            "refused without the CSRF header"
        );
        assert_eq!(
            get_json(address, "/api/alerts").await["seen_through"],
            2,
            "the refused request changed nothing"
        );
        assert_eq!(
            put_json(address, seen, &json!({"through": 99}), &both).await,
            ok(json!({"seen_through": 3})),
            "never past the newest alert"
        );
        assert_eq!(
            put_json(address, seen, &json!({"through": -1}), &both)
                .await
                .status,
            422,
            "a negative id isn't one"
        );
        assert_eq!(
            get_json(address, "/api/alerts").await["seen_through"],
            3,
            "every device reads the same marker"
        );
    });
}
