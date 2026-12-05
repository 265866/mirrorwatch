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
    /// Where stored release and model files live.
    #[serde(default)]
    pub storage: Storage,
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

/// The most `upload_mbps` allows, 100 Gbit/s, which no link reaches.
const MAX_UPLOAD_MBPS: u32 = 100_000;

/// `[storage]`: where stored release and model files live. Git mirrors always stay on the data
/// disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(try_from = "StorageTable")]
pub struct Storage {
    /// Which copies to keep.
    pub mode: StorageMode,
    /// The bucket, when one is set up.
    pub bucket: Option<Bucket>,
    /// The most an upload sends, in Mbit/s, or 0 for no limit.
    pub upload_mbps: u32,
}

/// Which copies of each stored file to keep.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageMode {
    /// Only on the data disk. Files already in the bucket are copied back.
    #[default]
    Local,
    /// On the data disk and, encrypted, in the bucket.
    Both,
    /// Only in the bucket, once each upload is confirmed.
    Cloud,
}

impl StorageMode {
    /// Whether new files go to the bucket.
    #[must_use]
    pub fn uploads(self) -> bool {
        matches!(self, Self::Both | Self::Cloud)
    }

    /// Its name in `mirrorwatch.toml`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Both => "both",
            Self::Cloud => "cloud",
        }
    }
}

/// An S3-compatible bucket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bucket {
    /// The S3 endpoint, such as `https://s3.us-west-004.backblazeb2.com`, without a trailing `/`.
    pub endpoint: String,
    /// The bucket's name.
    pub name: String,
    /// The region the endpoint signs for, such as `us-west-004`.
    pub region: String,
    /// The prefix the objects go under, without a leading or trailing `/`; empty for the root.
    pub prefix: String,
}

/// `[storage]` as written, and as the dashboard edits it, before its fields are checked
/// together. A blank endpoint, bucket and region name no bucket.
#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct StorageTable {
    /// Which copies to keep.
    #[serde(default)]
    pub mode: StorageMode,
    /// The S3 endpoint.
    #[serde(default)]
    pub endpoint: Option<String>,
    /// The bucket's name.
    #[serde(default)]
    pub bucket: Option<String>,
    /// The region the endpoint signs for.
    #[serde(default)]
    pub region: Option<String>,
    /// The prefix the objects go under.
    #[serde(default = "default_prefix")]
    pub prefix: String,
    /// The most an upload sends, in Mbit/s, or 0 for no limit.
    #[serde(default)]
    pub upload_mbps: u32,
}

impl StorageTable {
    /// The table that writes `storage`.
    #[must_use]
    pub fn from_storage(storage: &Storage) -> Self {
        let bucket = storage.bucket.as_ref();
        Self {
            mode: storage.mode,
            endpoint: bucket.map(|bucket| bucket.endpoint.clone()),
            bucket: bucket.map(|bucket| bucket.name.clone()),
            region: bucket.map(|bucket| bucket.region.clone()),
            prefix: bucket.map_or_else(default_prefix, |bucket| bucket.prefix.clone()),
            upload_mbps: storage.upload_mbps,
        }
    }
}

fn default_prefix() -> String {
    "mirrorwatch".to_owned()
}

impl TryFrom<StorageTable> for Storage {
    type Error = anyhow::Error;

    fn try_from(table: StorageTable) -> Result<Self> {
        let blank = |value: Option<String>| value.filter(|value| !value.trim().is_empty());
        let bucket = match (
            blank(table.endpoint),
            blank(table.bucket),
            blank(table.region),
        ) {
            (None, None, None) => None,
            (Some(endpoint), Some(name), Some(region)) => {
                Some(Bucket::try_new(&endpoint, &name, &region, &table.prefix)?)
            }
            _ => bail!("[storage] needs endpoint, bucket and region together, or none of them"),
        };
        if table.mode != StorageMode::Local && bucket.is_none() {
            bail!(
                "[storage] mode = \"{}\" needs endpoint, bucket and region",
                table.mode.as_str()
            );
        }
        if table.upload_mbps > MAX_UPLOAD_MBPS {
            bail!(
                "[storage] upload_mbps must be 0 to {MAX_UPLOAD_MBPS}, not {}",
                table.upload_mbps
            );
        }
        Ok(Self {
            mode: table.mode,
            bucket,
            upload_mbps: table.upload_mbps,
        })
    }
}

impl Bucket {
    /// A bucket, with each field checked.
    ///
    /// # Errors
    ///
    /// Fails when the endpoint isn't an `http` or `https` URL with a host and no path, query
    /// or fragment, the name isn't a valid S3 bucket name, the region is blank or holds a
    /// character no region has, or the prefix holds a part that is empty, `.` or `..`, or a
    /// character outside letters, digits, `-`, `_`, `.` and `/`.
    pub fn try_new(endpoint: &str, name: &str, region: &str, prefix: &str) -> Result<Self> {
        let endpoint = endpoint.trim().trim_end_matches('/');
        let usable = Url::parse(endpoint).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none()
        });
        if !usable {
            bail!(
                "[storage] endpoint must be an http:// or https:// URL with no path, such as \
                 https://s3.us-west-004.backblazeb2.com, not {endpoint:?}"
            );
        }
        let name = name.trim();
        let name_ok = (3..=63).contains(&name.len())
            && name.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"-.".contains(&byte)
            })
            && name.starts_with(|first: char| first.is_ascii_alphanumeric())
            && name.ends_with(|last: char| last.is_ascii_alphanumeric());
        if !name_ok {
            bail!(
                "[storage] bucket must be 3 to 63 lowercase letters, digits, `-` and `.`, \
                 starting and ending with a letter or digit, not {name:?}"
            );
        }
        let region = region.trim();
        if region.is_empty()
            || !region
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            bail!(
                "[storage] region must be letters, digits and `-`, such as us-west-004, not {region:?}"
            );
        }
        let prefix = prefix.trim().trim_matches('/');
        let prefix_ok = prefix.is_empty()
            || (prefix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_./".contains(&byte))
                && prefix
                    .split('/')
                    .all(|part| !matches!(part, "" | "." | "..")));
        if !prefix_ok {
            bail!(
                "[storage] prefix must be letters, digits, `-`, `_`, `.` and `/`, with no empty, \
                 `.` or `..` part, not {prefix:?}"
            );
        }
        Ok(Self {
            endpoint: endpoint.to_owned(),
            name: name.to_owned(),
            region: region.to_owned(),
            prefix: prefix.to_owned(),
        })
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
    fn storage_is_local_unless_set() {
        let config = Config::parse("").unwrap();
        assert_eq!(config.storage, Storage::default(), "local, no bucket");
        assert!(!config.storage.mode.uploads(), "nothing goes up");
    }

    #[test]
    fn a_bucket_parses_with_a_default_prefix() {
        let config = Config::parse(
            "[storage]\nmode = \"both\"\nendpoint = \"https://s3.us-west-004.backblazeb2.com/\"\n\
             bucket = \"my-archive\"\nregion = \"us-west-004\"\nupload_mbps = 50",
        )
        .unwrap();
        assert_eq!(config.storage.mode, StorageMode::Both, "the mode");
        assert_eq!(config.storage.upload_mbps, 50, "the limit");
        assert_eq!(
            config.storage.bucket,
            Some(Bucket {
                endpoint: "https://s3.us-west-004.backblazeb2.com".to_owned(),
                name: "my-archive".to_owned(),
                region: "us-west-004".to_owned(),
                prefix: "mirrorwatch".to_owned(),
            }),
            "the bucket, its endpoint without the trailing slash"
        );
    }

    #[test]
    fn storage_mistakes_fail() {
        let bucket = "endpoint = \"https://s3.example\"\nbucket = \"my-archive\"\nregion = \"r1\"";
        let cases = [
            ("mode = \"cloud\"".to_owned(), "cloud without a bucket"),
            ("mode = \"both\"".to_owned(), "both without a bucket"),
            ("mode = \"remote\"".to_owned(), "an unknown mode"),
            ("bucket = \"my-archive\"".to_owned(), "a bucket alone"),
            (format!("{bucket}\nendpont = \"x\""), "a misspelled key"),
            (
                bucket.replace("https://s3.example", "s3.example"),
                "an endpoint without a scheme",
            ),
            (
                bucket.replace("https://s3.example", "https://s3.example/bucket"),
                "an endpoint with a path",
            ),
            (
                bucket.replace("my-archive", "My_Archive"),
                "a bucket name S3 refuses",
            ),
            (
                bucket.replace("my-archive", "ab"),
                "a bucket name too short",
            ),
            (bucket.replace("r1", "r 1"), "a region with a space"),
            (
                format!("{bucket}\nprefix = \"a/../b\""),
                "a prefix that climbs",
            ),
            (
                format!("{bucket}\nprefix = \"a//b\""),
                "a prefix with an empty part",
            ),
            (
                format!("{bucket}\nupload_mbps = 100001"),
                "an upload limit past 100 Gbit/s",
            ),
            (
                format!("{bucket}\nupload_mbps = -1"),
                "a negative upload limit",
            ),
        ];
        for (table, what) in cases {
            assert!(
                Config::parse(&format!("[storage]\n{table}")).is_err(),
                "{what} should fail"
            );
        }
        let root = Config::parse(&format!("[storage]\n{bucket}\nprefix = \"/\"")).unwrap();
        assert_eq!(
            root.storage.bucket.map(|bucket| bucket.prefix),
            Some(String::new()),
            "a prefix of `/` is the bucket's root"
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
