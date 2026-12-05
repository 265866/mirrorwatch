//! `mirrorwatch.toml`: the settings and the watchlist.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Result, bail};
use reqwest::Url;
use serde::Deserialize;

use crate::repo_name::RepoName;
use crate::watched_item::WatchedItem;

/// The most items a pass checks at once. GitHub allows 100 requests in flight per account and
/// asks clients to keep well under it, and more checks at once than this mostly wait on the disk.
pub const MAX_PARALLEL_CHECKS: usize = 16;

/// The settings and the watchlist, read from `mirrorwatch.toml`. Unknown keys fail, so a typo
/// can't quietly turn a setting off.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Where the copies and the database live.
    #[serde(default = "default_data_dir")]
    pub data_dir: PathBuf,
    /// Minutes from the start of one pass over the watchlist to the start of the next.
    #[serde(default = "default_interval_minutes")]
    pub interval_minutes: u32,
    /// Below this much free space, in GB, mirrorwatch alerts once.
    #[serde(default = "default_min_free_gb")]
    pub min_free_gb: u64,
    /// mirrorwatch refuses a download that would leave less than this, in GB.
    #[serde(default = "default_reserve_gb")]
    pub reserve_gb: u64,
    /// The zstd level stored files are compressed at, 1 to 19.
    #[serde(default = "default_zstd_level")]
    pub zstd_level: i32,
    /// How many items a pass checks at once, 1 to [`MAX_PARALLEL_CHECKS`].
    #[serde(default = "default_parallel_checks")]
    pub parallel_checks: usize,
    /// Where the dashboard is reached, such as `http://100.64.0.1:3006`, without a trailing
    /// `/`. When set, alerts about an item link its page there. The dashboard can't edit it.
    #[serde(default)]
    pub dashboard_url: Option<String>,
    /// The sites' addresses. Only tests and mirrors change them.
    #[serde(default)]
    pub endpoints: Endpoints,
    /// The GitHub repositories to keep.
    #[serde(default)]
    pub github: Vec<GitHubEntry>,
    /// The Hugging Face models to keep.
    #[serde(default)]
    pub huggingface: Vec<HuggingFaceEntry>,
}

/// The base URLs of the sites, without a trailing `/`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Endpoints {
    /// GitHub's REST API.
    #[serde(default = "default_github_api")]
    pub github_api: String,
    /// Where GitHub serves git, the `https://github.com` of a clone URL.
    #[serde(default = "default_github_git")]
    pub github_git: String,
    /// The Hugging Face Hub.
    #[serde(default = "default_huggingface")]
    pub huggingface: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            github_api: default_github_api(),
            github_git: default_github_git(),
            huggingface: default_huggingface(),
        }
    }
}

/// A `[[github]]` entry.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitHubEntry {
    /// The repository, as `owner/name`.
    pub repo: RepoName,
    /// Why it's on the list. Only people read it.
    #[serde(default)]
    pub note: Option<String>,
    /// Whether to keep the release files too. On unless set to `false`.
    #[serde(default = "default_releases")]
    pub releases: bool,
}

/// A `[[huggingface]]` entry.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HuggingFaceEntry {
    /// The model, as `owner/name`.
    pub model: RepoName,
    /// Why it's on the list. Only people read it.
    #[serde(default)]
    pub note: Option<String>,
}

/// A watchlist entry with the settings that apply to it.
#[derive(Debug, Clone)]
pub struct Entry {
    /// What to keep.
    pub item: WatchedItem,
    /// Why it's on the list.
    pub note: Option<String>,
    /// For a GitHub repository, whether to keep its releases.
    pub releases: bool,
}

fn default_data_dir() -> PathBuf {
    PathBuf::from("/data")
}

fn default_interval_minutes() -> u32 {
    60
}

fn default_min_free_gb() -> u64 {
    50
}

fn default_reserve_gb() -> u64 {
    10
}

fn default_zstd_level() -> i32 {
    9
}

fn default_parallel_checks() -> usize {
    1
}

fn default_releases() -> bool {
    true
}

fn default_github_api() -> String {
    "https://api.github.com".to_owned()
}

fn default_github_git() -> String {
    "https://github.com".to_owned()
}

fn default_huggingface() -> String {
    "https://huggingface.co".to_owned()
}

/// Fails unless `url` is an `http` or `https` URL with a host and no query or fragment, which a
/// link to one of the dashboard's pages can start with.
fn check_dashboard_url(url: &str) -> Result<()> {
    let parsed = Url::parse(url).ok();
    let usable = parsed.is_some_and(|parsed| {
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
    });
    if !usable {
        bail!(
            "dashboard_url must be an http:// or https:// URL, such as http://100.64.0.1:3006, \
             not {url:?}"
        );
    }
    Ok(())
}

impl Config {
    /// Reads and checks `mirrorwatch.toml`.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be read, isn't valid TOML, has an unknown key, a setting out of
    /// range, or the same item twice.
    pub fn load(path: &Path) -> Result<Self> {
        use anyhow::Context as _;

        let text = fs::read_to_string(path)
            .with_context(|| format!("couldn't read {}", path.display()))?;
        Self::parse(&text).with_context(|| format!("{} is invalid", path.display()))
    }

    /// Parses and checks the text of `mirrorwatch.toml`.
    ///
    /// # Errors
    ///
    /// Fails as [`Config::load`] does, apart from reading the file.
    pub fn parse(text: &str) -> Result<Self> {
        let mut config: Self = toml::from_str(text)?;
        if config.interval_minutes == 0 {
            bail!("interval_minutes must be at least 1");
        }
        if !(1..=19).contains(&config.zstd_level) {
            bail!("zstd_level must be 1 to 19, not {}", config.zstd_level);
        }
        if !(1..=MAX_PARALLEL_CHECKS).contains(&config.parallel_checks) {
            bail!(
                "parallel_checks must be 1 to {MAX_PARALLEL_CHECKS}, not {}",
                config.parallel_checks
            );
        }
        if let Some(url) = &config.dashboard_url {
            check_dashboard_url(url)?;
        }
        for url in [
            &mut config.endpoints.github_api,
            &mut config.endpoints.github_git,
            &mut config.endpoints.huggingface,
        ]
        .into_iter()
        .chain(config.dashboard_url.as_mut())
        {
            let trimmed = url.trim_end_matches('/').len();
            url.truncate(trimmed);
        }
        let mut seen = HashSet::new();
        for entry in config.entries() {
            if !seen.insert(entry.item.key().to_lowercase()) {
                bail!("{} is on the watchlist twice", entry.item);
            }
        }
        Ok(config)
    }

    /// The watchlist, GitHub repositories first, in the file's order.
    #[must_use]
    pub fn entries(&self) -> Vec<Entry> {
        let mut entries = Vec::with_capacity(self.github.len() + self.huggingface.len());
        for github in &self.github {
            entries.push(Entry {
                item: WatchedItem::GitHub(github.repo.clone()),
                note: github.note.clone(),
                releases: github.releases,
            });
        }
        for model in &self.huggingface {
            entries.push(Entry {
                item: WatchedItem::HuggingFace(model.model.clone()),
                note: model.note.clone(),
                releases: false,
            });
        }
        entries
    }

    /// The time from the start of one pass to the start of the next.
    #[must_use]
    pub fn interval(&self) -> Duration {
        Duration::from_secs(u64::from(self.interval_minutes) * 60)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAMPLE: &str = r#"
        interval_minutes = 180

        [[github]]
        repo = "example-org/emulator"
        note = "Likely target"

        [[github]]
        repo = "example-org/tool"
        releases = false

        [[huggingface]]
        model = "example-lab/tiny-model"
    "#;

    #[test]
    fn an_example_watchlist_parses_with_defaults() {
        let config = Config::parse(EXAMPLE).unwrap();
        assert_eq!(config.interval(), Duration::from_hours(3), "180 minutes");
        assert_eq!(
            config.data_dir,
            PathBuf::from("/data"),
            "the default data directory"
        );
        assert_eq!(
            config.endpoints.github_api, "https://api.github.com",
            "the default API"
        );
        assert_eq!(config.parallel_checks, 1, "one item at a time by default");
        let entries = config.entries();
        let keys: Vec<String> = entries.iter().map(|entry| entry.item.key()).collect();
        assert_eq!(
            keys,
            [
                "github:example-org/emulator",
                "github:example-org/tool",
                "huggingface:example-lab/tiny-model"
            ],
            "every entry, GitHub first"
        );
        assert!(entries[0].releases, "releases default to on");
        assert!(!entries[1].releases, "`releases = false` turns them off");
        assert_eq!(
            entries[0].note.as_deref(),
            Some("Likely target"),
            "the note is kept"
        );
    }

    #[test]
    fn an_empty_file_is_an_empty_watchlist() {
        let config = Config::parse("").unwrap();
        assert!(config.entries().is_empty(), "nothing to watch");
    }

    #[test]
    fn mistakes_fail_instead_of_being_ignored() {
        let cases = [
            ("intervl_minutes = 5", "a misspelled setting"),
            (
                "[[github]]\nrepo = \"not-a-repo\"",
                "a repository without an owner",
            ),
            (
                "[[github]]\nrepo = \"a/b\"\nrelease = false",
                "a misspelled entry key",
            ),
            (
                "[[github]]\nrepo = \"a/b\"\n[[github]]\nrepo = \"A/b\"",
                "the same repository twice",
            ),
            ("interval_minutes = 0", "no interval"),
            ("zstd_level = 22", "a zstd level past 19"),
            ("parallel_checks = 0", "no checks at once"),
            ("parallel_checks = 17", "more checks at once than allowed"),
            ("parallel_checks = -1", "a negative count of checks"),
            (
                "dashboard_url = \"mw.example.ts.net\"",
                "a dashboard URL without a scheme",
            ),
            (
                "dashboard_url = \"ftp://mw.example\"",
                "a dashboard URL that isn't http",
            ),
            (
                "dashboard_url = \"http://mw.example/?a=1\"",
                "a dashboard URL with a query",
            ),
            ("dashboard_url = 3006", "a dashboard URL that isn't text"),
        ];
        for (text, what) in cases {
            assert!(Config::parse(text).is_err(), "{what} should fail");
        }
    }

    #[test]
    fn parallel_checks_accepts_its_whole_range() {
        for count in [1, MAX_PARALLEL_CHECKS] {
            let config = Config::parse(&format!("parallel_checks = {count}")).unwrap();
            assert_eq!(config.parallel_checks, count, "{count} at once");
        }
    }

    #[test]
    fn the_dashboard_url_is_optional_and_loses_a_trailing_slash() {
        assert_eq!(
            Config::parse("").unwrap().dashboard_url,
            None,
            "absent by default"
        );
        let config = Config::parse("dashboard_url = \"https://mw.example.ts.net:3006/\"").unwrap();
        assert_eq!(
            config.dashboard_url.as_deref(),
            Some("https://mw.example.ts.net:3006"),
            "no trailing slash"
        );
    }

    #[test]
    fn endpoints_lose_a_trailing_slash() {
        let config = Config::parse("[endpoints]\nhuggingface = \"http://127.0.0.1:9/\"").unwrap();
        assert_eq!(
            config.endpoints.huggingface, "http://127.0.0.1:9",
            "no trailing slash"
        );
        assert_eq!(
            config.endpoints.github_git, "https://github.com",
            "others keep defaults"
        );
    }
}
