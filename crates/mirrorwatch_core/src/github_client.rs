//! The GitHub REST calls mirrorwatch makes: a repository's status and its releases.

use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, HeaderMap, IF_NONE_MATCH, LINK, RETRY_AFTER};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde::Deserialize;
use tokio::time::{self, Instant};

use crate::repo_name::RepoName;
use crate::timestamp::Timestamp;

/// The longest mirrorwatch waits for GitHub's rate limit to reset before it gives up on a
/// request.
const MAX_RATE_LIMIT_WAIT: Duration = Duration::from_mins(15);

/// The least time between two requests to the API, so checks run at once stay under GitHub's
/// secondary limit of 900 requests a minute, at 600.
const MIN_REQUEST_GAP: Duration = Duration::from_millis(100);

/// A client for GitHub's REST API.
#[derive(Debug)]
pub struct GitHubClient {
    http: Client,
    api: String,
    token: Option<String>,
    pacer: Pacer,
}

/// Books each request a time at least [`MIN_REQUEST_GAP`] after the one before.
#[derive(Debug, Default)]
struct Pacer {
    next: Mutex<Option<Instant>>,
}

impl Pacer {
    /// When a request asked for at `now` may go: `now`, or the earliest time the last booked
    /// request allows.
    fn book(&self, now: Instant) -> Result<Instant> {
        let mut next = self
            .next
            .lock()
            .map_err(|_| anyhow!("a request to GitHub panicked while booking its time"))?;
        let slot = next.map_or(now, |next| next.max(now));
        *next = Some(slot + MIN_REQUEST_GAP);
        Ok(slot)
    }
}

/// What GitHub says about a repository.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepoStatus {
    /// It's up. `full_name` differs from the name asked for when the repository was renamed.
    Available {
        /// The name GitHub answered with.
        full_name: String,
    },
    /// HTTP 451: blocked for legal reasons.
    Blocked {
        /// The reason GitHub gives, such as `dmca`.
        reason: Option<String>,
        /// The published notice.
        notice_url: Option<String>,
    },
    /// HTTP 404: deleted, made private, or never there.
    NotFound,
}

/// One page of a repository's releases.
#[derive(Debug, Clone)]
pub enum ReleasesPage {
    /// The page hasn't changed since the `ETag` sent with the request.
    NotModified,
    /// The page.
    Page {
        /// The releases on it.
        releases: Vec<Release>,
        /// The next page, if there is one.
        next: Option<String>,
        /// The page's `ETag`.
        etag: Option<String>,
    },
}

/// A release, as GitHub lists it.
#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    /// GitHub's id for it.
    pub id: u64,
    /// The tag it's attached to.
    pub tag_name: String,
    /// Its title.
    pub name: Option<String>,
    /// Its notes.
    pub body: Option<String>,
    /// Whether it's a draft.
    #[serde(default)]
    pub draft: bool,
    /// Whether it's a prerelease.
    #[serde(default)]
    pub prerelease: bool,
    /// When it was published.
    pub published_at: Option<String>,
    /// Its files.
    #[serde(default)]
    pub assets: Vec<Asset>,
}

/// A file attached to a release.
#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    /// GitHub's id for it. A replaced file gets a new id.
    pub id: u64,
    /// Its file name.
    pub name: String,
    /// Its size in bytes.
    pub size: u64,
    /// `uploaded` once the upload finished.
    pub state: String,
    /// Its digest as `sha256:<hex>`, which GitHub lists for files uploaded since mid-2025.
    pub digest: Option<String>,
    /// Where anyone can download it.
    pub browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct BlockedBody {
    block: Option<Block>,
}

#[derive(Debug, Deserialize)]
struct Block {
    reason: Option<String>,
    html_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RepoBody {
    full_name: String,
    #[serde(default)]
    disabled: bool,
}

impl GitHubClient {
    /// A client for the API at `api`, such as `https://api.github.com`.
    #[must_use]
    pub fn new(http: Client, api: &str, token: Option<String>) -> Self {
        Self {
            http,
            api: api.to_owned(),
            token,
            pacer: Pacer::default(),
        }
    }

    fn get(&self, url: &str) -> RequestBuilder {
        let request = self
            .http
            .get(url)
            .header(ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28");
        match &self.token {
            Some(token) => request.header(AUTHORIZATION, format!("Bearer {token}")),
            None => request,
        }
    }

    /// Sends a request no sooner than [`MIN_REQUEST_GAP`] after the last, waiting out the rate
    /// limit and retrying once if GitHub says it's spent and resets soon.
    async fn send(&self, url: &str, etag: Option<&str>) -> Result<Response> {
        for attempt in 0..2 {
            time::sleep_until(self.pacer.book(Instant::now())?).await;
            let mut request = self.get(url);
            if let Some(etag) = etag {
                request = request.header(IF_NONE_MATCH, etag);
            }
            let response = request.send().await?;
            if !rate_limited(response.status(), response.headers()) {
                return Ok(response);
            }
            let wait = rate_limit_wait(response.headers(), Timestamp::now());
            if attempt == 1 || wait > MAX_RATE_LIMIT_WAIT {
                bail!(
                    "GitHub's rate limit is spent; it resets in {} s",
                    wait.as_secs()
                );
            }
            tracing::info!(
                seconds = wait.as_secs(),
                "waiting for GitHub's rate limit to reset"
            );
            time::sleep(wait).await;
        }
        bail!("GitHub's rate limit is spent")
    }

    /// Whether `repo` is up, taken down, or gone. A 451, a 403 that names a block (GitHub's
    /// answer for a repository blocked under its terms), and a repository GitHub marks
    /// `disabled` are all taken down.
    ///
    /// # Errors
    ///
    /// Fails on a network error, a spent rate limit, a rejected token, or any answer other than
    /// 200, 404, 451, or a 403 that names a block.
    pub async fn repo_status(&self, repo: &RepoName) -> Result<RepoStatus> {
        let url = format!("{}/repos/{}/{}", self.api, repo.owner(), repo.name());
        let response = self.send(&url, None).await?;
        match response.status() {
            StatusCode::OK => {
                let body: RepoBody = response.json().await?;
                if body.disabled {
                    return Ok(RepoStatus::Blocked {
                        reason: Some("GitHub disabled the repository".to_owned()),
                        notice_url: None,
                    });
                }
                Ok(RepoStatus::Available {
                    full_name: body.full_name,
                })
            }
            StatusCode::NOT_FOUND => Ok(RepoStatus::NotFound),
            status @ (StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS | StatusCode::FORBIDDEN) => {
                let block = response
                    .json::<BlockedBody>()
                    .await
                    .ok()
                    .and_then(|body| body.block);
                match block {
                    Some(block) => Ok(RepoStatus::Blocked {
                        reason: block.reason,
                        notice_url: block.html_url,
                    }),
                    None if status == StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => {
                        Ok(RepoStatus::Blocked {
                            reason: None,
                            notice_url: None,
                        })
                    }
                    None => bail!("GitHub answered {status} for {repo}"),
                }
            }
            status => bail!("GitHub answered {status} for {repo}"),
        }
    }

    /// The URL of the first page of `repo`'s releases.
    #[must_use]
    pub fn releases_url(&self, repo: &RepoName) -> String {
        format!(
            "{}/repos/{}/{}/releases?per_page=100",
            self.api,
            repo.owner(),
            repo.name()
        )
    }

    /// One page of releases. With `etag`, an unchanged page comes back as
    /// [`ReleasesPage::NotModified`], which costs nothing against the rate limit.
    ///
    /// # Errors
    ///
    /// Fails on a network error, a spent rate limit, or any answer other than 200 or 304.
    pub async fn releases_page(&self, url: &str, etag: Option<&str>) -> Result<ReleasesPage> {
        let response = self.send(url, etag).await?;
        match response.status() {
            StatusCode::NOT_MODIFIED => Ok(ReleasesPage::NotModified),
            StatusCode::OK => {
                let headers = response.headers().clone();
                let releases: Vec<Release> = response.json().await?;
                Ok(ReleasesPage::Page {
                    releases,
                    next: next_link(&headers),
                    etag: headers
                        .get(ETAG)
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned),
                })
            }
            status => bail!("GitHub answered {status} for its releases"),
        }
    }

    /// Starts downloading a release file. Public downloads go through a CDN that isn't counted
    /// against the API's rate limit, so no token is sent.
    ///
    /// # Errors
    ///
    /// Fails on a network error or an answer other than success.
    pub async fn download_asset(&self, asset: &Asset) -> Result<Response> {
        let response = self
            .http
            .get(&asset.browser_download_url)
            .header(ACCEPT, "application/octet-stream")
            .send()
            .await?;
        if !response.status().is_success() {
            bail!("downloading {} answered {}", asset.name, response.status());
        }
        Ok(response)
    }
}

/// Whether GitHub refused a request for its rate limits: a 429, or a 403 when the hourly limit
/// is spent or a `Retry-After` gives the wait the limit on requests at once or per minute needs.
fn rate_limited(status: StatusCode, headers: &HeaderMap) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS
        || (status == StatusCode::FORBIDDEN
            && (remaining(headers) == Some(0) || headers.contains_key(RETRY_AFTER)))
}

fn remaining(headers: &HeaderMap) -> Option<u64> {
    headers
        .get("x-ratelimit-remaining")?
        .to_str()
        .ok()?
        .parse()
        .ok()
}

/// How long to wait before the rate limit allows another request: `Retry-After` when given,
/// otherwise until `x-ratelimit-reset`, otherwise a minute.
fn rate_limit_wait(headers: &HeaderMap, now: Timestamp) -> Duration {
    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    if let Some(seconds) = header(RETRY_AFTER.as_str()).and_then(|value| value.parse::<u64>().ok())
    {
        return Duration::from_secs(seconds);
    }
    if let Some(reset) = header("x-ratelimit-reset").and_then(|value| value.parse::<i64>().ok()) {
        let seconds = u64::try_from(reset.saturating_sub(now.unix())).unwrap_or(0);
        return Duration::from_secs(seconds + 1);
    }
    Duration::from_secs(60)
}

/// The `rel="next"` URL of a `Link` header.
fn next_link(headers: &HeaderMap) -> Option<String> {
    let link = headers.get(LINK)?.to_str().ok()?;
    for part in link.split(',') {
        let (url, params) = part.split_once(';')?;
        if params
            .split(';')
            .any(|param| param.trim() == "rel=\"next\"")
        {
            let url = url.trim().strip_prefix('<')?.strip_suffix('>')?;
            return Some(url.to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use reqwest::header::HeaderValue;

    use super::*;

    #[test]
    fn the_next_link_is_found_among_others() {
        let mut headers = HeaderMap::new();
        headers.insert(
            LINK,
            HeaderValue::from_static(
                "<https://api.example/r?page=1>; rel=\"prev\", \
                 <https://api.example/r?page=3>; rel=\"next\", \
                 <https://api.example/r?page=9>; rel=\"last\"",
            ),
        );
        assert_eq!(
            next_link(&headers).as_deref(),
            Some("https://api.example/r?page=3"),
            "the next page"
        );
        headers.insert(
            LINK,
            HeaderValue::from_static("<https://api.example/r?page=1>; rel=\"prev\""),
        );
        assert_eq!(next_link(&headers), None, "the last page has no next");
    }

    #[test]
    fn requests_are_booked_at_least_the_gap_apart() {
        let pacer = Pacer::default();
        let start = Instant::now();
        let booked = [
            pacer.book(start).unwrap(),
            pacer.book(start).unwrap(),
            pacer.book(start + Duration::from_millis(50)).unwrap(),
            pacer.book(start + Duration::from_secs(1)).unwrap(),
        ];
        assert_eq!(
            booked.map(|slot| slot - start),
            [
                Duration::ZERO,
                MIN_REQUEST_GAP,
                MIN_REQUEST_GAP * 2,
                Duration::from_secs(1)
            ],
            "the first goes at once, the next two wait their turn, and one asked for later goes \
             when asked"
        );
    }

    #[test]
    fn a_403_is_a_rate_limit_only_when_github_says_so() {
        let mut headers = HeaderMap::new();
        assert!(
            !rate_limited(StatusCode::FORBIDDEN, &headers),
            "a plain 403, such as a block"
        );
        assert!(
            rate_limited(StatusCode::TOO_MANY_REQUESTS, &headers),
            "a 429"
        );
        headers.insert(RETRY_AFTER, HeaderValue::from_static("60"));
        assert!(
            rate_limited(StatusCode::FORBIDDEN, &headers),
            "a secondary limit names its wait"
        );
        let mut spent = HeaderMap::new();
        spent.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        assert!(
            rate_limited(StatusCode::FORBIDDEN, &spent),
            "the hourly limit is spent"
        );
        assert!(
            !rate_limited(StatusCode::OK, &headers),
            "a success with a Retry-After"
        );
    }

    #[test]
    fn the_wait_prefers_retry_after_then_the_reset_time() {
        let now = Timestamp::from_unix(1_000).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-ratelimit-reset", HeaderValue::from_static("1100"));
        assert_eq!(
            rate_limit_wait(&headers, now),
            Duration::from_secs(101),
            "until the reset"
        );
        headers.insert(RETRY_AFTER, HeaderValue::from_static("30"));
        assert_eq!(
            rate_limit_wait(&headers, now),
            Duration::from_secs(30),
            "Retry-After wins"
        );
        assert_eq!(
            rate_limit_wait(&HeaderMap::new(), now),
            Duration::from_secs(60),
            "no headers"
        );
    }
}
