//! The dashboard's HTTP server: the JSON API under `/api`, downloads, and the built web UI.
//! `crates/mirrorwatch/web/src/api/types.ts` describes every route and body.

use std::fs;
use std::net::IpAddr;
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use axum::body::{self, Body};
use axum::extract::{Path, Query, Request, State};
use axum::http::{Extensions, HeaderMap, HeaderValue, Method, StatusCode, Version, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::sync::Notify;
use tokio::task;
use tower_http::compression::predicate::SizeAbove;
use tower_http::compression::{CompressionLayer, Predicate};
use tower_http::services::ServeFile;

use crate::archiver::DATA_BYTES_FLAG;
use crate::blob_store::BlobStore;
use crate::check_requests::{CheckRequests, RequestedCheck};
use crate::cloud_store::{self, CloudStore, CurrentCloud};
use crate::cloud_sync::{
    self, CLOUD_DAILY_FLAG, CLOUD_PROBLEM_FLAG, CLOUD_TARGET_FLAG, CopyCounts,
};
use crate::config::{Config, Storage, StorageTable};
use crate::config_file::{ConfigFile, EntryFields, Settings};
use crate::dashboard_query::{
    AlertView, DashboardQuery, ItemSummary, KeptFile, PassView, ReleaseView, RevisionView,
    SnapshotView,
};
use crate::database::Database;
use crate::git_mirror::GitMirror;
use crate::git_reader::{self, GitReader, Resolution};
use crate::github_client::GitHubClient;
use crate::hugging_face_client::HuggingFaceClient;
use crate::name_lookup::{Lookup, NameLookup};
use crate::repo_name::RepoName;
use crate::secrets::Secrets;
use crate::sha256_digest::Sha256Digest;
use crate::tar_archive::{self, TarArchive};
use crate::timestamp::Timestamp;
use crate::watched_item::WatchedItem;
use crate::{disk_space, download};

/// The flag the service keeps the next pass's start time in.
pub const NEXT_PASS_FLAG: &str = "next_pass_at";

/// The header every request that changes something carries. A cross-site form or `fetch`
/// can't send it without a CORS preflight, which the server never answers.
const CSRF_HEADER: &str = "x-mirrorwatch";

/// The smallest answer worth packing: a smaller one fits in one packet either way.
const PACK_FROM_BYTES: u16 = 1024;

/// The folder of the UI's build whose files carry a hash of their content in their names.
const HASHED: &str = "assets";

/// What the handlers share.
#[derive(Debug)]
pub struct WebState {
    database: Database,
    query: DashboardQuery,
    reader: GitReader,
    blobs: BlobStore,
    config: ConfigFile,
    data_dir: PathBuf,
    web_dir: Option<PathBuf>,
    allowed_hosts: Vec<String>,
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the pass loop waits on the same Notify")
    )]
    wake: Arc<Notify>,
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the pass loop takes the same requests")
    )]
    checks: Arc<CheckRequests>,
    lookup: NameLookup,
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the sync loop sets the bucket the dashboard reads"
        )
    )]
    cloud: Arc<CurrentCloud>,
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the sync loop waits on the same Notify")
    )]
    storage_wake: Arc<Notify>,
    secrets: Secrets,
}

/// What the server needs to start.
#[derive(Debug)]
pub struct WebOptions {
    /// The configuration file the dashboard edits.
    pub config_path: PathBuf,
    /// The settings in effect, for the data directory and the git host.
    pub config: Config,
    /// The built web UI, or `None` to serve only the API.
    pub web_dir: Option<PathBuf>,
    /// Host names the server answers besides IP addresses, `localhost`, one-label names and
    /// Tailscale's `*.ts.net`.
    pub allowed_hosts: Vec<String>,
    /// Notified to start a pass now.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the pass loop waits on the same Notify")
    )]
    pub wake: Arc<Notify>,
    /// Where a request to check one item now goes, for the pass loop.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the pass loop takes the same requests")
    )]
    pub checks: Arc<CheckRequests>,
    /// The tokens a name lookup asks GitHub and the Hub with, and the bucket's credentials and
    /// archive key, for testing storage settings before they're saved.
    pub secrets: Secrets,
    /// The bucket in use, which the sync loop sets.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(
            shared_ownership,
            reason = "the sync loop sets the bucket the dashboard reads"
        )
    )]
    pub cloud: Arc<CurrentCloud>,
    /// Notified to sync the bucket now, after the storage settings change.
    #[cfg_attr(
        dylint_lib = "trellis_lints",
        expect(shared_ownership, reason = "the sync loop waits on the same Notify")
    )]
    pub storage_wake: Arc<Notify>,
}

/// The routes, ready to serve.
///
/// # Errors
///
/// Fails when the HTTP client for name lookups can't be built.
pub fn router(database: &Database, options: WebOptions) -> Result<Router> {
    let http = Client::builder()
        .user_agent(concat!("mirrorwatch/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(5))
        .build()?;
    let endpoints = &options.config.endpoints;
    let lookup = NameLookup::new(
        GitHubClient::new(
            http.clone(),
            &endpoints.github_api,
            options.secrets.github_token.clone(),
        ),
        HuggingFaceClient::new(
            http,
            &endpoints.huggingface,
            options.secrets.huggingface_token.clone(),
        ),
    );
    let mirror = GitMirror::new(
        &options.config.data_dir,
        &options.config.endpoints.github_git,
        None,
    );
    let state = Arc::new(WebState {
        database: database.clone(),
        query: DashboardQuery::new(database),
        reader: GitReader::new(mirror),
        blobs: BlobStore::new(&options.config.data_dir, options.config.zstd_level),
        config: ConfigFile::new(&options.config_path),
        data_dir: options.config.data_dir,
        web_dir: options.web_dir,
        allowed_hosts: options.allowed_hosts,
        wake: options.wake,
        checks: options.checks,
        lookup,
        cloud: options.cloud,
        storage_wake: options.storage_wake,
        secrets: options.secrets,
    });
    let item = "/api/items/github/{owner}/{name}";
    Ok(Router::new()
        .route("/api/overview", routing::get(overview))
        .route(
            "/api/items/{kind}/{owner}/{name}",
            routing::get(item_detail),
        )
        .route(
            "/api/items/{kind}/{owner}/{name}/check",
            routing::post(check_item),
        )
        .route(&format!("{item}/refs"), routing::get(refs))
        .route(&format!("{item}/tree"), routing::get(tree))
        .route(&format!("{item}/blob"), routing::get(blob))
        .route(&format!("{item}/raw"), routing::get(raw))
        .route(&format!("{item}/archive"), routing::get(archive))
        .route(&format!("{item}/bundle"), routing::get(bundle))
        .route(&format!("{item}/log"), routing::get(log))
        .route(&format!("{item}/commit"), routing::get(commit))
        .route(&format!("{item}/compare"), routing::get(compare))
        .route(&format!("{item}/resolve"), routing::get(resolve))
        .route(
            &format!("{item}/releases/{{id}}/archive"),
            routing::get(release_archive),
        )
        .route(
            "/api/items/huggingface/{owner}/{name}/revisions/{revision}/archive",
            routing::get(revision_archive),
        )
        .route("/api/lookup", routing::get(lookup_name))
        .route("/api/blobs/{sha256}", routing::get(stored_file))
        .route("/api/alerts", routing::get(alerts))
        .route("/api/alerts/seen", routing::put(mark_alerts_seen))
        .route("/api/passes", routing::get(passes).post(start_pass))
        .route("/api/watchlist", routing::get(watchlist).post(add_entry))
        .route(
            "/api/watchlist/{kind}/{owner}/{name}",
            routing::put(update_entry).delete(remove_entry),
        )
        .route("/api/settings", routing::put(set_settings))
        .route("/api/storage", routing::get(storage).put(set_storage))
        .route("/api/{*rest}", routing::any(no_route))
        .fallback(routing::get(web_ui))
        .layer(packed())
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state))
}

/// Packs JSON answers with Brotli or gzip, as the caller accepts. Downloads and files shown as
/// text go out as they're stored, since most are archives and any can be larger than memory, and
/// the UI's build packed its own files.
fn packed() -> CompressionLayer<impl Predicate> {
    let is_json = |_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions| {
        headers
            .get(header::CONTENT_TYPE)
            .is_some_and(|value| value == "application/json")
    };
    CompressionLayer::new().compress_when(SizeAbove::new(PACK_FROM_BYTES).and(is_json))
}

#[cfg_attr(
    dylint_lib = "trellis_lints",
    expect(
        shared_ownership,
        reason = "axum hands each handler its own clone of the state"
    )
)]
type Shared = State<Arc<WebState>>;

/// An error answer: `{ "error": message }`.
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: &str) -> Self {
        Self {
            status,
            message: message.to_owned(),
        }
    }

    fn bad_request(error: &anyhow::Error) -> Self {
        Self::new(StatusCode::BAD_REQUEST, &format!("{error:#}"))
    }

    /// A 500 for a failure the client couldn't have avoided, logged since it shouldn't happen.
    fn internal(error: &anyhow::Error) -> Self {
        tracing::error!(error = format!("{error:#}"), "an API request failed");
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, &format!("{error:#}"))
    }

    fn not_found(error: &anyhow::Error) -> Self {
        Self::new(StatusCode::NOT_FOUND, &format!("{error:#}"))
    }
}

#[cfg_attr(
    dylint_lib = "trellis_lints",
    expect(
        from_without_constructor,
        reason = "an error type: handlers build it from `anyhow::Error` only through `?`"
    )
)]
impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        Self::internal(&error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// Refuses requests for a host name that could be a DNS-rebinding page, and requests that
/// change something without the CSRF header and a JSON body.
async fn guard(State(state): Shared, request: Request, next: Next) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    if !host.is_some_and(|host| host_allowed(host, &state.allowed_hosts)) {
        return ApiError::new(StatusCode::FORBIDDEN, "this host name isn't allowed")
            .into_response();
    }
    let method = request.method();
    if method != Method::GET && method != Method::HEAD {
        let headers = request.headers();
        let marked = headers.get(CSRF_HEADER).is_some_and(|value| value == "1");
        let json_body = method == Method::DELETE
            || headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.starts_with("application/json"));
        if !marked || !json_body {
            return ApiError::new(
                StatusCode::FORBIDDEN,
                "send X-Mirrorwatch: 1 and a JSON body to change anything",
            )
            .into_response();
        }
    }
    let api = request.uri().path().starts_with("/api/");
    let mut response = next.run(request).await;
    if api
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .is_none_or(|value| value != "application/json")
    {
        response = json_error(response).await;
    }
    let headers = response.headers_mut();
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    response
}

/// Rewrites an error answer that isn't `{ "error": ... }`, such as axum's plain-text answer to a
/// malformed query or body, or its empty 405, into that shape. Success answers pass unchanged.
async fn json_error(response: Response) -> Response {
    let status = response.status();
    if !status.is_client_error() && !status.is_server_error() {
        return response;
    }
    let text = match body::to_bytes(response.into_body(), 64 << 10).await {
        Ok(bytes) if !bytes.is_empty() => String::from_utf8_lossy(&bytes).into_owned(),
        _ => status.canonical_reason().unwrap_or("error").to_owned(),
    };
    ApiError::new(status, &text).into_response()
}

/// Whether the `Host` header names this server: an IP address, `localhost`, a one-label name
/// such as a `MagicDNS` short name, a Tailscale `*.ts.net` name, or one of `allowed`. A page on
/// another domain that rebinds its DNS to this address still sends its own name.
fn host_allowed(host: &str, allowed: &[String]) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') {
        return rest
            .split_once(']')
            .is_some_and(|(ip, _)| ip.parse::<IpAddr>().is_ok());
    } else {
        host.rsplit_once(':').map_or(host, |(name, port)| {
            if port.bytes().all(|byte| byte.is_ascii_digit()) {
                name
            } else {
                host
            }
        })
    };
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    name.parse::<IpAddr>().is_ok()
        || name == "localhost"
        || (!name.is_empty() && !name.contains('.'))
        || name.ends_with(".ts.net")
        || allowed
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&name))
}

/// `value` as JSON, or a 304 with no body when `asked`, the request's headers, names this same
/// JSON as one the caller holds. The tag is a SHA-256 of the whole answer, so two that differ never
/// share one, and weak, since a packed copy carries it too. `no-cache` has the browser keep the
/// answer and ask with its tag each time, which the UI's plain `fetch` needs no part in.
fn unless_held(asked: &HeaderMap, value: &impl Serialize) -> ApiResult<Response> {
    use sha2::Digest as _;

    let text = serde_json::to_string(value).map_err(anyhow::Error::from)?;
    let digest = Sha256Digest::from_bytes(Sha256::digest(&text).into());
    let tag = format!("W/\"{digest}\"");
    let held = asked
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|held| held.trim() == "*" || held.trim() == tag);
    let headers = [
        (header::ETAG, tag),
        (header::CACHE_CONTROL, "private, no-cache".to_owned()),
        (header::VARY, header::ACCEPT_ENCODING.to_string()),
    ];
    if held {
        return Ok((StatusCode::NOT_MODIFIED, headers).into_response());
    }
    let json = [(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    )];
    Ok((headers, json, text).into_response())
}

async fn no_route() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such API route")
}

#[derive(Debug, Serialize)]
struct Disk {
    free_bytes: u64,
    total_bytes: u64,
    data_bytes: u64,
    min_free_gb: u64,
    reserve_gb: u64,
}

#[derive(Debug, Serialize)]
struct Overview {
    items: Vec<ItemSummary>,
    disk: Disk,
    last_pass: Option<PassView>,
    next_pass_at: Option<String>,
    interval_minutes: u32,
    version: &'static str,
}

async fn overview(State(state): Shared, asked: HeaderMap) -> ApiResult<Response> {
    let config = state.config.load().ok();
    let data_bytes = state
        .query
        .flag(DATA_BYTES_FLAG)
        .await?
        .and_then(|value| value.parse().ok());
    let overview = Overview {
        items: state.query.items().await?,
        disk: Disk {
            free_bytes: disk_space::free_bytes(&state.data_dir)?,
            total_bytes: disk_space::total_bytes(&state.data_dir)?,
            data_bytes: data_bytes.unwrap_or(0),
            min_free_gb: config.as_ref().map_or(0, |config| config.min_free_gb),
            reserve_gb: config.as_ref().map_or(0, |config| config.reserve_gb),
        },
        last_pass: state.query.passes().await?.into_iter().next(),
        next_pass_at: state.query.flag(NEXT_PASS_FLAG).await?,
        interval_minutes: config.as_ref().map_or(0, |config| config.interval_minutes),
        version: env!("CARGO_PKG_VERSION"),
    };
    unless_held(&asked, &overview)
}

/// The `{kind}/{owner}/{name}` of an item route.
#[derive(Debug, Deserialize)]
struct ItemPath {
    kind: String,
    owner: String,
    name: String,
}

/// The `{owner}/{name}` of a GitHub repository route.
#[derive(Debug, Deserialize)]
struct RepoPath {
    owner: String,
    name: String,
}

fn watched_item(kind: &str, owner: &str, name: &str) -> ApiResult<WatchedItem> {
    let repo = RepoName::try_new(&format!("{owner}/{name}"))
        .map_err(|error| ApiError::bad_request(&error))?;
    match kind {
        "github" => Ok(WatchedItem::GitHub(repo)),
        "huggingface" => Ok(WatchedItem::HuggingFace(repo)),
        other => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            &format!("no kind {other:?}"),
        )),
    }
}

/// The summary of `item`, or 404 when mirrorwatch never watched it.
async fn known(state: &WebState, item: &WatchedItem) -> ApiResult<ItemSummary> {
    state
        .query
        .item(&item.key())
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, &format!("{item} isn't watched")))
}

/// A GitHub repository mirrorwatch watched.
async fn known_repo(state: &WebState, path: &RepoPath) -> ApiResult<RepoName> {
    let item = watched_item("github", &path.owner, &path.name)?;
    known(state, &item).await?;
    Ok(item.repo().clone())
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum ItemDetail {
    GitHub {
        #[serde(flatten)]
        summary: ItemSummary,
        releases_kept: bool,
        default_branch: Option<String>,
        snapshots: Vec<SnapshotView>,
        releases: Vec<ReleaseView>,
        requested_checks: Vec<RequestedCheck>,
    },
    HuggingFace {
        #[serde(flatten)]
        summary: ItemSummary,
        revisions: Vec<RevisionView>,
        requested_checks: Vec<RequestedCheck>,
    },
}

/// One item, with what's kept of it. The outcomes are read first, so the rest is at least as new as
/// the newest of them.
async fn item_detail(
    State(state): Shared,
    Path(path): Path<ItemPath>,
) -> ApiResult<Json<ItemDetail>> {
    let item = watched_item(&path.kind, &path.owner, &path.name)?;
    let key = item.key();
    let requested_checks = state.checks.outcomes(&key).await;
    let summary = known(&state, &item).await?;
    Ok(Json(match item {
        WatchedItem::GitHub(_) => {
            let releases_kept = state.config.load().ok().is_none_or(|config| {
                config
                    .entries()
                    .into_iter()
                    .find(|entry| entry.item.key() == key)
                    .is_none_or(|entry| entry.releases)
            });
            ItemDetail::GitHub {
                summary,
                releases_kept,
                default_branch: state.query.default_branch(&key).await?,
                snapshots: state.query.snapshots(&key).await?,
                releases: state.query.releases(&key).await?,
                requested_checks,
            }
        }
        WatchedItem::HuggingFace(_) => ItemDetail::HuggingFace {
            summary,
            revisions: state.query.revisions(&key).await?,
            requested_checks,
        },
    }))
}

#[derive(Debug, Deserialize)]
struct RefsQuery {
    snapshot: Option<String>,
}

async fn refs(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<RefsQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    let key = WatchedItem::GitHub(repo).key();
    let refs = state.query.refs_at(&key, query.snapshot.as_deref()).await?;
    Ok(Json(
        serde_json::to_value(refs).map_err(anyhow::Error::from)?,
    ))
}

#[derive(Debug, Deserialize)]
struct FileQuery {
    oid: String,
    #[serde(default)]
    path: String,
    /// Set by `raw` to show the file as text in the browser rather than download it.
    inline: Option<String>,
}

async fn tree(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<FileQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, &query.path)?;
    let entries = state
        .reader
        .tree(&repo, &query.oid, &query.path)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(Json(
        serde_json::to_value(entries).map_err(anyhow::Error::from)?,
    ))
}

async fn blob(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<FileQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, &query.path)?;
    let view = state
        .reader
        .blob(&repo, &query.oid, &query.path)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(Json(
        serde_json::to_value(view).map_err(anyhow::Error::from)?,
    ))
}

async fn raw(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<FileQuery>,
) -> ApiResult<Response> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, &query.path)?;
    let stdout = state
        .reader
        .raw(&repo, &query.oid, &query.path)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    let path_in_tree = git_reader::checked_path(&query.path).unwrap_or("file");
    let name = path_in_tree.rsplit('/').next().unwrap_or("file");
    let disposition = if query.inline.is_some() {
        Disposition::InlineText
    } else {
        Disposition::Attachment
    };
    Ok(download(Body::from_stream(stdout), name, disposition))
}

#[derive(Debug, Deserialize)]
struct OidQuery {
    oid: String,
}

async fn archive(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<OidQuery>,
) -> ApiResult<Response> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, "")?;
    let stdout = state
        .reader
        .archive(&repo, &query.oid)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    let short = query.oid.get(..12).unwrap_or(&query.oid);
    Ok(download(
        Body::from_stream(stdout),
        &format!("{}-{short}.tar.gz", repo.name()),
        Disposition::Attachment,
    ))
}

async fn bundle(State(state): Shared, Path(path): Path<RepoPath>) -> ApiResult<Response> {
    let repo = known_repo(&state, &path).await?;
    let stdout = state
        .reader
        .bundle(&repo)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(download(
        Body::from_stream(stdout),
        &format!("{}-{}.bundle", repo.owner(), repo.name()),
        Disposition::Attachment,
    ))
}

#[derive(Debug, Deserialize)]
struct LogQuery {
    oid: String,
    #[serde(default)]
    skip: usize,
    #[serde(default)]
    path: String,
}

async fn log(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<LogQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, &query.path)?;
    let log = state
        .reader
        .log(&repo, &query.oid, query.skip, &query.path)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(Json(
        serde_json::to_value(log).map_err(anyhow::Error::from)?,
    ))
}

async fn commit(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<OidQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.oid, "")?;
    let diff = state
        .reader
        .commit(&repo, &query.oid)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(Json(
        serde_json::to_value(diff).map_err(anyhow::Error::from)?,
    ))
}

#[derive(Debug, Deserialize)]
struct CompareQuery {
    from: String,
    to: String,
}

async fn compare(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<CompareQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    checked(&query.from, "")?;
    checked(&query.to, "")?;
    let diff = state
        .reader
        .compare(&repo, &query.from, &query.to)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    Ok(Json(
        serde_json::to_value(diff).map_err(anyhow::Error::from)?,
    ))
}

#[derive(Debug, Deserialize)]
struct ResolveQuery {
    rev: String,
}

async fn resolve(
    State(state): Shared,
    Path(path): Path<RepoPath>,
    Query(query): Query<ResolveQuery>,
) -> ApiResult<Json<Value>> {
    let repo = known_repo(&state, &path).await?;
    let prefix =
        git_reader::checked_prefix(&query.rev).map_err(|error| ApiError::bad_request(&error))?;
    let resolution = state
        .reader
        .resolve(&repo, &prefix)
        .await
        .map_err(|e| ApiError::not_found(&e))?;
    match resolution {
        Resolution::Commit(oid) => Ok(Json(json!({ "oid": oid }))),
        Resolution::Missing => Err(ApiError::new(
            StatusCode::NOT_FOUND,
            &format!("no commit's id starts with {prefix}"),
        )),
        Resolution::Ambiguous => Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            &format!("{prefix} starts more than one object's id; give more digits"),
        )),
    }
}

/// Answers 400 for a malformed object id or path, before git sees either.
fn checked(oid: &str, path: &str) -> ApiResult<()> {
    git_reader::checked_oid(oid).map_err(|error| ApiError::bad_request(&error))?;
    git_reader::checked_path(path).map_err(|error| ApiError::bad_request(&error))?;
    Ok(())
}

#[derive(Debug, Deserialize)]
struct BlobPath {
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct BlobQuery {
    name: Option<String>,
    inline: Option<String>,
}

async fn stored_file(
    State(state): Shared,
    Path(path): Path<BlobPath>,
    Query(query): Query<BlobQuery>,
) -> ApiResult<Response> {
    let digest =
        Sha256Digest::from_hex(&path.sha256).map_err(|error| ApiError::bad_request(&error))?;
    let missing = || ApiError::new(StatusCode::NOT_FOUND, &format!("no stored file {digest}"));
    let copies = state.database.blob(digest).await?.ok_or_else(missing)?;
    let cloud = copies.uploaded_size.and(state.cloud.get());
    let stored = state
        .blobs
        .locate(digest, copies.record.compressed, cloud.as_ref())
        .ok_or_else(missing)?;
    let name = query.name.unwrap_or_else(|| digest.to_string());
    let disposition = if query.inline.is_some() {
        Disposition::InlineText
    } else {
        Disposition::Attachment
    };
    let body = Body::from_stream(tar_archive::stream_stored(stored, copies.record.size));
    Ok(download(body, &name, disposition))
}

/// The `{owner}/{name}/{id}` of a release route.
#[derive(Debug, Deserialize)]
struct ReleasePath {
    owner: String,
    name: String,
    id: u64,
}

async fn release_archive(
    State(state): Shared,
    Path(path): Path<ReleasePath>,
) -> ApiResult<Response> {
    let item = watched_item("github", &path.owner, &path.name)?;
    known(&state, &item).await?;
    let missing = || {
        ApiError::new(
            StatusCode::NOT_FOUND,
            &format!("{item} has no release {}", path.id),
        )
    };
    let id = i64::try_from(path.id).map_err(|_| missing())?;
    let release = state
        .query
        .release_files(&item.key(), id)
        .await?
        .ok_or_else(missing)?;
    let archive = tar_of(&state.blobs, state.cloud.get().as_ref(), &release.files)?;
    let tag = release.tag_name.replace('/', "-");
    Ok(download(
        Body::from_stream(archive.stream()),
        &format!("{}-{tag}.tar", item.repo().name()),
        Disposition::Attachment,
    ))
}

/// The `{owner}/{name}/{revision}` of a model revision route.
#[derive(Debug, Deserialize)]
struct RevisionPath {
    owner: String,
    name: String,
    revision: String,
}

async fn revision_archive(
    State(state): Shared,
    Path(path): Path<RevisionPath>,
) -> ApiResult<Response> {
    let item = watched_item("huggingface", &path.owner, &path.name)?;
    known(&state, &item).await?;
    let files = state
        .query
        .revision_files(&item.key(), &path.revision)
        .await?
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::NOT_FOUND,
                &format!("{item} has no revision {}", path.revision),
            )
        })?;
    let archive = tar_of(&state.blobs, state.cloud.get().as_ref(), &files)?;
    let short = path.revision.get(..7).unwrap_or(&path.revision);
    Ok(download(
        Body::from_stream(archive.stream()),
        &format!("{}-{short}.tar", item.repo().name()),
        Disposition::Attachment,
    ))
}

/// A `.tar` of `files` as they're stored. A file whose path could leave the directory the
/// archive is unpacked in, which a model's upstream could name, is left out with a warning; the
/// rest still download. A file the database records but the store lacks fails the request before
/// anything is sent. A file only the bucket holds is read from `cloud`.
fn tar_of(
    blobs: &BlobStore,
    cloud: Option<&CloudStore>,
    files: &[KeptFile],
) -> ApiResult<TarArchive> {
    let mut archive = TarArchive::new();
    for file in files {
        let cloud = cloud.filter(|_| file.uploaded);
        let Some(stored) = blobs.locate(file.sha256, file.compressed, cloud) else {
            return Err(
                anyhow::anyhow!("{} is recorded but missing from the store", file.path).into(),
            );
        };
        let modified = Timestamp::parse_rfc3339(&file.stored_at)
            .ok()
            .and_then(|time| u64::try_from(time.unix()).ok())
            .unwrap_or(0);
        if let Err(error) = archive.add(&file.path, stored, file.size, modified) {
            tracing::warn!(
                error = format!("{error:#}"),
                "left a file out of an archive"
            );
        }
    }
    Ok(archive)
}

#[derive(Debug, Deserialize)]
struct LookupQuery {
    name: String,
}

/// Where a name exists, for picking the kind of an item being added. It changes nothing, so it
/// needs no CSRF header.
async fn lookup_name(
    State(state): Shared,
    Query(query): Query<LookupQuery>,
) -> ApiResult<Json<Lookup>> {
    let name = RepoName::try_new(&query.name).map_err(|error| ApiError::bad_request(&error))?;
    Ok(Json(state.lookup.lookup(&name).await))
}

/// How a download is offered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Disposition {
    /// Saved as a file.
    Attachment,
    /// Shown as plain text, never run as HTML.
    InlineText,
}

/// A streamed body with headers that save it as the last part of `name`, or show it as plain
/// text.
fn download(body: Body, name: &str, disposition: Disposition) -> Response {
    let name = name
        .rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or("download");
    let mut response = Response::new(body);
    let headers = response.headers_mut();
    let (content_type, mode) = match disposition {
        Disposition::Attachment => ("application/octet-stream", "attachment"),
        Disposition::InlineText => ("text/plain; charset=utf-8", "inline"),
    };
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    let value = format!(
        "{mode}; filename=\"{}\"; filename*=UTF-8''{}",
        ascii_name(name),
        encoded_name(name)
    );
    if let Ok(value) = HeaderValue::from_str(&value) {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    response
}

/// `name` with anything outside printable ASCII, and quotes and slashes, replaced by `_`.
fn ascii_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_graphic() && !matches!(c, '"' | '\\' | '/') || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The bytes `filename*` escapes: everything but letters, digits and `-._`.
const FILE_NAME: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_');

/// `name` percent-encoded for `filename*`.
fn encoded_name(name: &str) -> String {
    percent_encoding::utf8_percent_encode(name, FILE_NAME).to_string()
}

#[derive(Debug, Serialize)]
struct Alerts {
    alerts: Vec<AlertView>,
    seen_through: i64,
}

async fn alerts(State(state): Shared, asked: HeaderMap) -> ApiResult<Response> {
    let alerts = Alerts {
        alerts: state.query.alerts().await?,
        seen_through: state.database.alerts_seen_through().await?,
    };
    unless_held(&asked, &alerts)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SeenThrough {
    through: u32,
}

#[derive(Debug, Serialize)]
struct Seen {
    seen_through: i64,
}

/// Moves the shared seen marker forward to `through`, so every device's badge agrees. It never
/// moves back, nor past the newest alert.
async fn mark_alerts_seen(
    State(state): Shared,
    Json(body): Json<SeenThrough>,
) -> ApiResult<Json<Seen>> {
    let seen_through = state
        .database
        .mark_alerts_seen(i64::from(body.through))
        .await?;
    Ok(Json(Seen { seen_through }))
}

async fn passes(State(state): Shared) -> ApiResult<Json<Value>> {
    let passes = state.query.passes().await?;
    Ok(Json(
        serde_json::to_value(passes).map_err(anyhow::Error::from)?,
    ))
}

/// Starts a pass now when the loop is waiting for the next one. A pass that's running already
/// covers the request, so it queues nothing.
async fn start_pass(State(state): Shared) -> StatusCode {
    state.wake.notify_waiters();
    StatusCode::ACCEPTED
}

/// Asks the pass loop to check one item on the watchlist as soon as it can, without a pass and
/// without moving the next one. The answer holds the request's number. The item's
/// `requested_checks` say how it ended, and its `last_checked_at` moves then.
async fn check_item(State(state): Shared, Path(path): Path<ItemPath>) -> ApiResult<Response> {
    let item = watched_item(&path.kind, &path.owner, &path.name)?;
    let key = item.key();
    let config = state
        .config
        .load()
        .map_err(|error| ApiError::new(StatusCode::CONFLICT, &format!("{error:#}")))?;
    if !config.entries().iter().any(|entry| entry.item.key() == key) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            &format!("{item} isn't on the watchlist"),
        ));
    }
    let request = state.checks.request(&key).await;
    Ok((StatusCode::ACCEPTED, Json(json!({ "request": request }))).into_response())
}

/// Runs `change` on the config file off the async workers, since it reads, fsyncs and renames.
#[cfg_attr(
    dylint_lib = "trellis_lints",
    expect(
        shared_ownership,
        reason = "the blocking task needs its own handle on the state"
    )
)]
async fn edit_config(
    state: Arc<WebState>,
    change: impl FnOnce(&ConfigFile) -> Result<()> + Send + 'static,
) -> ApiResult<()> {
    task::spawn_blocking(move || change(&state.config))
        .await
        .map_err(anyhow::Error::from)?
        .map_err(|error| refused(&error))
}

/// Brings the items the dashboard lists in line with the watchlist just written, so an added,
/// edited or removed entry shows at once rather than after the next pass.
async fn sync_items(state: &WebState) -> ApiResult<()> {
    let config = state.config.load().map_err(|error| refused(&error))?;
    state
        .database
        .sync_watchlist(&config.entries(), Timestamp::now())
        .await?;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
struct WatchlistEntry {
    kind: String,
    name: String,
    #[serde(default)]
    note: Option<String>,
    #[serde(default = "default_releases")]
    releases: bool,
}

fn default_releases() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize)]
struct SettingsBody {
    interval_minutes: u32,
    min_free_gb: u64,
    reserve_gb: u64,
    zstd_level: i32,
    parallel_checks: usize,
}

#[derive(Debug, Serialize)]
struct Watchlist {
    entries: Vec<WatchlistEntry>,
    settings: SettingsBody,
}

async fn watchlist(State(state): Shared) -> ApiResult<Json<Watchlist>> {
    let config = state
        .config
        .load()
        .map_err(|error| ApiError::new(StatusCode::CONFLICT, &format!("{error:#}")))?;
    let entries: Vec<WatchlistEntry> = config
        .entries()
        .into_iter()
        .map(|entry| WatchlistEntry {
            kind: entry.item.kind().to_owned(),
            name: entry.item.repo().to_string(),
            note: entry.note,
            releases: entry.releases,
        })
        .collect();
    Ok(Json(Watchlist {
        entries,
        settings: SettingsBody {
            interval_minutes: config.interval_minutes,
            min_free_gb: config.min_free_gb,
            reserve_gb: config.reserve_gb,
            zstd_level: config.zstd_level,
            parallel_checks: config.parallel_checks,
        },
    }))
}

/// Maps a refused edit to 400: the file stays as it was.
fn refused(error: &anyhow::Error) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, &format!("{error:#}"))
}

async fn add_entry(State(state): Shared, Json(entry): Json<WatchlistEntry>) -> ApiResult<Response> {
    let (owner, name) = entry.name.split_once('/').unwrap_or((&entry.name, ""));
    let item = watched_item(&entry.kind, owner, name)?;
    let (note, releases) = (entry.note.clone(), entry.releases);
    edit_config(Arc::clone(&state), move |config| {
        config.add(
            &item,
            EntryFields {
                note: note.as_deref(),
                releases,
            },
        )
    })
    .await?;
    sync_items(&state).await?;
    state.wake.notify_one();
    Ok((StatusCode::CREATED, Json(entry)).into_response())
}

#[derive(Debug, Deserialize)]
struct EntryChange {
    #[serde(default)]
    note: Option<String>,
    #[serde(default = "default_releases")]
    releases: bool,
}

async fn update_entry(
    State(state): Shared,
    Path(path): Path<ItemPath>,
    Json(change): Json<EntryChange>,
) -> ApiResult<StatusCode> {
    let item = watched_item(&path.kind, &path.owner, &path.name)?;
    edit_config(Arc::clone(&state), move |config| {
        config.update(
            &item,
            EntryFields {
                note: change.note.as_deref(),
                releases: change.releases,
            },
        )
    })
    .await?;
    sync_items(&state).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_entry(State(state): Shared, Path(path): Path<ItemPath>) -> ApiResult<StatusCode> {
    let item = watched_item(&path.kind, &path.owner, &path.name)?;
    edit_config(Arc::clone(&state), move |config| config.remove(&item)).await?;
    sync_items(&state).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_settings(
    State(state): Shared,
    Json(body): Json<SettingsBody>,
) -> ApiResult<StatusCode> {
    let settings = Settings {
        interval_minutes: body.interval_minutes,
        min_free_gb: body.min_free_gb,
        reserve_gb: body.reserve_gb,
        zstd_level: body.zstd_level,
        parallel_checks: body.parallel_checks,
    };
    edit_config(Arc::clone(&state), move |config| {
        config.set_settings(settings)
    })
    .await?;
    state.wake.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

/// Which of the bucket's secrets the environment sets. The values never leave the server.
#[derive(Debug, Serialize)]
struct StorageSecrets {
    access_key_id: bool,
    secret_access_key: bool,
    archive_key: bool,
}

#[derive(Debug, Serialize)]
struct StorageView {
    settings: StorageTable,
    secrets: StorageSecrets,
    /// The archive key's id, when the key is set and valid.
    key_id: Option<String>,
    /// Whether files were uploaded, so the bucket, endpoint, prefix and key can't change.
    locked: bool,
    copies: CopyCounts,
    problem: Option<String>,
    checked_at: Option<String>,
}

async fn storage(State(state): Shared) -> ApiResult<Json<StorageView>> {
    let config = state
        .config
        .load()
        .map_err(|error| ApiError::new(StatusCode::CONFLICT, &format!("{error:#}")))?;
    let copies = state.database.blob_copies().await?;
    let blobs = state.blobs.clone();
    let counts = task::spawn_blocking(move || cloud_sync::count_copies(&blobs, &copies))
        .await
        .map_err(anyhow::Error::from)?;
    let secrets = &state.secrets;
    Ok(Json(StorageView {
        settings: StorageTable::from_storage(&config.storage),
        secrets: StorageSecrets {
            access_key_id: secrets.s3_access_key_id.is_some(),
            secret_access_key: secrets.s3_secret_access_key.is_some(),
            archive_key: secrets.archive_key.is_some(),
        },
        key_id: cloud_store::archive_identity(secrets)
            .ok()
            .map(|identity| cloud_store::key_id(&identity.to_public())),
        locked: state.database.uploaded_count().await? > 0,
        copies: counts,
        problem: state.query.flag(CLOUD_PROBLEM_FLAG).await?,
        checked_at: state.query.flag(CLOUD_DAILY_FLAG).await?,
    }))
}

/// Saves the storage settings once they work: a bucket is tested with a small encrypted
/// object first. Files already uploaded pin the bucket, endpoint, prefix and archive key; the
/// bucket can only be cleared, which forgets those copies, once the data disk holds every file.
async fn set_storage(
    State(state): Shared,
    Json(body): Json<StorageTable>,
) -> ApiResult<StatusCode> {
    let storage = Storage::try_from(body).map_err(|error| ApiError::bad_request(&error))?;
    let _changing = state.cloud.changing().await;
    let store =
        CloudStore::from_config(&storage, &state.secrets).map_err(|error| refused(&error))?;
    let uploaded = state.database.uploaded_count().await?;
    let forget = match &store {
        Some(store) => {
            if let Err(error) = cloud_sync::check_target(&state.database, store.target()).await {
                return Err(ApiError::new(StatusCode::CONFLICT, &format!("{error:#}")));
            }
            let scratch = cloud_sync::scratch_dir(&state.data_dir);
            fs::create_dir_all(&scratch).map_err(anyhow::Error::from)?;
            store
                .probe(&download::temporary_path(&scratch, "probe"))
                .await
                .map_err(|error| {
                    let error = error.context("the bucket didn't pass a test");
                    ApiError::new(StatusCode::BAD_REQUEST, &cloud_store::describe(&error))
                })?;
            false
        }
        None if uploaded == 0 => false,
        None => {
            let copies = state.database.blob_copies().await?;
            let blobs = state.blobs.clone();
            let counts = task::spawn_blocking(move || cloud_sync::count_copies(&blobs, &copies))
                .await
                .map_err(anyhow::Error::from)?;
            if counts.cloud_only > 0 {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    &format!(
                        "{} stored files are only in the bucket; set the mode to local and wait \
                         until they're copied back before clearing the bucket",
                        counts.cloud_only
                    ),
                ));
            }
            true
        }
    };
    edit_config(Arc::clone(&state), move |config| {
        config.set_storage(&storage)
    })
    .await?;
    if forget {
        state.database.forget_uploads().await?;
        state.database.set_flag(CLOUD_TARGET_FLAG, None).await?;
    }
    state.storage_wake.notify_one();
    Ok(StatusCode::NO_CONTENT)
}

/// Serves the built web UI: the file the path names, or `index.html` for any other path, so
/// the UI's own routes load on a reload. `/` gets `overview.html`, where the build has drawn that
/// page's frame. A missing file of a build is a 404, or a page an upgrade
/// left open would get HTML for the script it asks for. A file goes out as the copy the build packed, if there is
/// one the caller accepts.
async fn web_ui(State(state): Shared, request: Request) -> ApiResult<Response> {
    let Some(root) = &state.web_dir else {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "this build serves no web UI",
        ));
    };
    let wanted = web_file(root, request.uri().path());
    let drawn = root.join("overview.html");
    let path = match wanted.filter(|path| *path != drawn && path.is_file()) {
        Some(path) => path,
        None if names_built_file(request.uri().path()) => {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "this build has no such file",
            ));
        }
        None if request.uri().path() == "/" && drawn.is_file() => drawn,
        None => root.join("index.html"),
    };
    let cache = if path.starts_with(root.join(HASHED)) {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let served = ServeFile::new(&path)
        .precompressed_br()
        .precompressed_gzip()
        .try_call(without_conditions(&request))
        .await
        .map_err(anyhow::Error::from)?;
    if served.status() != StatusCode::OK {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "the web UI isn't built",
        ));
    }
    let mut response = served.map(Body::new);
    let response_headers = response.headers_mut();
    response_headers.remove(header::ACCEPT_RANGES);
    response_headers.remove(header::LAST_MODIFIED);
    response_headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    response_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type(&path)),
    );
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    Ok(response)
}

/// Whether `uri_path` can only name a file of a build: anything in `assets/`, or a script or
/// stylesheet anywhere but under `/items/`, where the UI's routes end in the names of repositories
/// and their files, such as `chart.js`.
fn names_built_file(uri_path: &str) -> bool {
    let path = FsPath::new(uri_path.trim_start_matches('/'));
    path.starts_with(HASHED)
        || !path.starts_with("items")
            && path.extension().is_some_and(|extension| {
                extension == "js" || extension == "mjs" || extension == "css"
            })
}

/// `request` with only its method and `Accept-Encoding`. A file's time can't tell two builds
/// apart, so it must not answer a conditional request, and a range gets the whole file.
fn without_conditions(request: &Request) -> Request {
    let mut plain = Request::new(Body::empty());
    request.method().clone_into(plain.method_mut());
    for accepted in request.headers().get_all(header::ACCEPT_ENCODING) {
        plain
            .headers_mut()
            .append(header::ACCEPT_ENCODING, accepted.clone());
    }
    plain
}

/// The file under `root` that `uri_path` names, or `None` when it would leave `root`.
fn web_file(root: &FsPath, uri_path: &str) -> Option<PathBuf> {
    let relative = PathBuf::from(uri_path.trim_start_matches('/'));
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return None;
    }
    Some(root.join(relative))
}

fn content_type(path: &FsPath) -> &'static str {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_that_rebinding_could_send_are_refused() {
        let allowed = ["mirrors.example".to_owned()];
        for host in [
            "100.64.0.7:3006",
            "[fd7a:115c::1]:3006",
            "localhost:8080",
            "myhost",
            "myhost.tail1234.ts.net",
            "mirrors.example",
        ] {
            assert!(host_allowed(host, &allowed), "{host} should be allowed");
        }
        for host in [
            "evil.example.com",
            "evil.example.com:3006",
            "ts.net.evil.com",
            "",
        ] {
            assert!(!host_allowed(host, &allowed), "{host:?} should be refused");
        }
    }

    #[test]
    fn web_files_stay_under_the_root() {
        let root = FsPath::new("/srv/web");
        assert_eq!(
            web_file(root, "/assets/app.js"),
            Some(PathBuf::from("/srv/web/assets/app.js")),
            "a file"
        );
        assert_eq!(web_file(root, "/../etc/passwd"), None, "climbing out");
    }

    #[test]
    fn download_names_are_safe_in_the_header() {
        assert_eq!(
            ascii_name("a\"b/c\\d é.bin"),
            "a_b_c_d _.bin",
            "quotes, slashes and non-ASCII"
        );
        assert_eq!(encoded_name("é x.bin"), "%C3%A9%20x.bin", "percent-encoded");
    }
}
