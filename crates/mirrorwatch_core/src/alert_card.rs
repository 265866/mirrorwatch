//! What an alert says, apart from where it goes: a severity, a title, a Markdown description, and
//! fields whose values stay structured, so Discord and the dashboard each render them their own
//! way. The builders here write every card mirrorwatch sends.

use anyhow::{Result, bail};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};

use crate::disk_space;
use crate::repo_name::RepoName;
use crate::timestamp::Timestamp;
use crate::watched_item::WatchedItem;

/// The most commits a force-push card counts as dropped; past it, the card says `50+`.
pub const DROPPED_LIMIT: usize = 50;

/// The most characters of an error a card quotes.
const ERROR_CHARACTERS: usize = 300;

/// The most fields a card holds, Discord's limit.
const MAX_FIELDS: usize = 25;

/// How much an alert asks for attention, which sets its color.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    /// Something was lost or is at risk: a takedown, a disappearance, a full disk.
    Critical,
    /// Something needs a look: failing checks, a force-push, a broken configuration.
    Warning,
    /// A problem that alerted is over.
    Recovered,
    /// Nothing is wrong, such as a test alert or an alert from before cards.
    Info,
}

impl Severity {
    /// The value the database stores.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Critical => "critical",
            Self::Warning => "warning",
            Self::Recovered => "recovered",
            Self::Info => "info",
        }
    }

    /// Reads a value the database stored.
    ///
    /// # Errors
    ///
    /// Fails on a value [`Severity::as_str`] never writes.
    pub fn parse(text: &str) -> Result<Self> {
        Ok(match text {
            "critical" => Self::Critical,
            "warning" => Self::Warning,
            "recovered" => Self::Recovered,
            "info" => Self::Info,
            other => bail!("unknown severity {other:?} in the database"),
        })
    }
}

/// One piece of a field's value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Part {
    /// Plain text, shown as written.
    Text {
        /// The text.
        text: String,
    },
    /// Text in a monospace font, such as a commit id or an error.
    Code {
        /// The text.
        text: String,
    },
    /// A link.
    Link {
        /// What it shows.
        label: String,
        /// Where it goes.
        url: String,
    },
    /// A moment, which each reader shows in its own way and time zone.
    Time {
        /// The moment.
        at: Timestamp,
    },
}

impl Part {
    /// Plain text.
    #[must_use]
    pub fn text(text: &str) -> Self {
        Self::Text {
            text: text.to_owned(),
        }
    }

    /// Monospace text.
    #[must_use]
    pub fn code(text: &str) -> Self {
        Self::Code {
            text: text.to_owned(),
        }
    }

    /// A link to `url` that shows `label`.
    #[must_use]
    pub fn link(label: &str, url: &str) -> Self {
        Self::Link {
            label: label.to_owned(),
            url: url.to_owned(),
        }
    }

    /// The part as Markdown for a reader with no other markup: code in backticks, a link as its
    /// URL, and a time as RFC 3339.
    fn plain(&self) -> String {
        match self {
            Self::Text { text } => text.clone(),
            Self::Code { text } => format!("`{text}`"),
            Self::Link { url, .. } => url.clone(),
            Self::Time { at } => at.rfc3339(),
        }
    }
}

/// A page of the dashboard that shows more about a field, such as the compare view of a
/// force-push.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardLink {
    /// What the link says, such as `Compare`.
    pub label: String,
    /// The page's path on the dashboard, such as `/items/github/owner/name/compare?…`. Discord
    /// gets it only when `dashboard_url` is set, which it follows.
    pub path: String,
}

/// A labelled value on a card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertField {
    /// The label.
    pub name: String,
    /// The value, in pieces, each rendered by its kind.
    pub value: Vec<Part>,
    /// The dashboard's page for more, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dashboard: Option<DashboardLink>,
}

impl AlertField {
    /// A field with `value` and no dashboard page.
    #[must_use]
    pub fn new(name: &str, value: Vec<Part>) -> Self {
        Self {
            name: name.to_owned(),
            value,
            dashboard: None,
        }
    }
}

/// An alert, as one card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertCard {
    /// How much it asks for attention.
    pub severity: Severity,
    /// One line, plain text.
    pub title: String,
    /// Markdown, or empty.
    pub description: String,
    /// The facts, in order.
    pub fields: Vec<AlertField>,
}

/// What mirrorwatch kept of an item, for a card that says it's down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Kept {
    /// Snapshots of a repository, revisions of a model.
    pub versions: u64,
    /// Release files of a repository, files of a model.
    pub files: u64,
}

/// One ref a sync found force-pushed, for [`AlertCard::force_pushed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForcedMove {
    /// The full ref name, such as `refs/heads/main`.
    pub ref_name: String,
    /// What it named before.
    pub from: String,
    /// What it names now.
    pub to: String,
    /// The commits `from` has and `to` lacks, counted up to [`DROPPED_LIMIT`] and one more, or
    /// `None` when git couldn't count them.
    pub dropped: Option<usize>,
    /// The snapshot that keeps `from`.
    pub kept_in: Option<String>,
}

/// The bytes a dashboard query value escapes: everything but letters, digits and `-._~`.
const QUERY_VALUE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// The item's page on its site.
fn upstream(item: &WatchedItem) -> Part {
    let host = match item {
        WatchedItem::GitHub(_) => "github.com",
        WatchedItem::HuggingFace(_) => "huggingface.co",
    };
    let repo = item.repo();
    Part::link(&format!("{host}/{repo}"), &format!("https://{host}/{repo}"))
}

/// The field every item card starts with: a link to the item's page on its site.
fn site(item: &WatchedItem) -> AlertField {
    AlertField::new("Site", vec![upstream(item)])
}

/// The dashboard's page for the item `key` names, such as `/items/github/owner/name`, or `None`
/// for a key that isn't an item's.
#[must_use]
pub fn item_page(key: &str) -> Option<String> {
    let (kind, name) = key.split_once(':')?;
    matches!(kind, "github" | "huggingface").then(|| format!("/items/{kind}/{name}"))
}

/// `text` cut to `limit` characters, the last of them `…` when anything was cut.
#[must_use]
pub fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let kept: String = text.chars().take(limit.saturating_sub(1)).collect();
    format!("{kept}…")
}

/// `count` and the noun, singular for one.
fn counted(count: u64, one: &str, many: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { many })
}

/// What was kept of the item, such as `3 snapshots, 12 release files`.
fn kept_field(item: &WatchedItem, kept: Kept) -> AlertField {
    let (versions, files) = match item {
        WatchedItem::GitHub(_) => (
            counted(kept.versions, "snapshot", "snapshots"),
            counted(kept.files, "release file", "release files"),
        ),
        WatchedItem::HuggingFace(_) => (
            counted(kept.versions, "revision", "revisions"),
            counted(kept.files, "file", "files"),
        ),
    };
    let text = match (kept.versions, kept.files) {
        (0, 0) => "nothing".to_owned(),
        (_, 0) => versions,
        _ => format!("{versions}, {files}"),
    };
    AlertField::new("Kept", vec![Part::Text { text }])
}

/// When the last copy was kept, or that none was.
fn last_kept_field(last_kept: Option<Timestamp>) -> AlertField {
    let value = match last_kept {
        Some(at) => Part::Time { at },
        None => Part::text("never; no copy was kept"),
    };
    AlertField::new("Last kept", vec![value])
}

/// One line of an error, cut to [`ERROR_CHARACTERS`].
fn error_text(error: &str) -> String {
    let line: Vec<&str> = error.split_whitespace().collect();
    truncate(&line.join(" "), ERROR_CHARACTERS)
}

/// The short form of a ref name: `main` for `refs/heads/main`, `v1` for `refs/tags/v1`.
fn short_ref(name: &str) -> &str {
    name.strip_prefix("refs/heads/")
        .or_else(|| name.strip_prefix("refs/tags/"))
        .unwrap_or(name)
}

/// The first 7 characters of an object id, as git shortens one.
fn short_oid(oid: &str) -> String {
    oid.chars().take(7).collect()
}

/// The dashboard's compare view of `ref_name` from `from` to `to`.
fn compare_page(repo: &RepoName, ref_name: &str, from: &str, to: &str) -> String {
    let encode =
        |value: &str| percent_encoding::utf8_percent_encode(value, QUERY_VALUE).to_string();
    format!(
        "/items/github/{repo}/compare?ref={}&from={}&to={}",
        encode(ref_name),
        encode(from),
        encode(to)
    )
}

/// The field for one forced ref: its old and new ids and what it dropped.
fn move_field(repo: &RepoName, change: &ForcedMove) -> AlertField {
    let mut value = vec![
        Part::code(&short_oid(&change.from)),
        Part::text(" → "),
        Part::code(&short_oid(&change.to)),
    ];
    if let Some(dropped) = change.dropped {
        let text = if dropped > DROPPED_LIMIT {
            format!(" · {DROPPED_LIMIT}+ commits dropped")
        } else {
            format!(
                " · {}",
                counted(
                    u64::try_from(dropped).unwrap_or(u64::MAX),
                    "commit dropped",
                    "commits dropped"
                )
            )
        };
        value.push(Part::Text { text });
    }
    AlertField {
        name: short_ref(&change.ref_name).to_owned(),
        value,
        dashboard: Some(DashboardLink {
            label: "Compare".to_owned(),
            path: compare_page(repo, &change.ref_name, &change.from, &change.to),
        }),
    }
}

/// `items` joined as English does: `a`, `a and b`, `a, b and c`.
fn and_list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

impl AlertCard {
    /// The item was taken down: blocked for legal reasons or disabled by its site.
    #[must_use]
    pub fn taken_down(
        item: &WatchedItem,
        detail: Option<&str>,
        kept: Kept,
        last_kept: Option<Timestamp>,
    ) -> Self {
        Self {
            severity: Severity::Critical,
            title: format!("{} was taken down", item.repo()),
            description: detail.unwrap_or_default().to_owned(),
            fields: vec![
                site(item),
                kept_field(item, kept),
                last_kept_field(last_kept),
            ],
        }
    }

    /// The item's site says it doesn't exist.
    #[must_use]
    pub fn gone(item: &WatchedItem, kept: Kept, last_kept: Option<Timestamp>) -> Self {
        Self {
            severity: Severity::Critical,
            title: format!("{} is gone", item.repo()),
            description: "The site says it doesn't exist: it may have been deleted, made private, \
                          or renamed."
                .to_owned(),
            fields: vec![
                site(item),
                kept_field(item, kept),
                last_kept_field(last_kept),
            ],
        }
    }

    /// The item is up again after a takedown or a disappearance.
    #[must_use]
    pub fn available_again(item: &WatchedItem) -> Self {
        Self {
            severity: Severity::Recovered,
            title: format!("{} is available again", item.repo()),
            description: "The site serves it again, and mirrorwatch keeps copying it.".to_owned(),
            fields: vec![site(item)],
        }
    }

    /// The item's checks work again after failures that alerted.
    #[must_use]
    pub fn kept_again(item: &WatchedItem) -> Self {
        Self {
            severity: Severity::Recovered,
            title: format!("{} is being kept again", item.repo()),
            description: "Its checks work again.".to_owned(),
            fields: vec![site(item)],
        }
    }

    /// The item's last `failures` checks failed, the last with `error`, the first at `since`.
    #[must_use]
    pub fn failing(
        item: &WatchedItem,
        failures: u32,
        error: &str,
        since: Option<Timestamp>,
    ) -> Self {
        let mut fields = vec![
            site(item),
            AlertField::new("Last error", vec![Part::code(&error_text(error))]),
        ];
        if let Some(at) = since {
            fields.push(AlertField::new("Failing since", vec![Part::Time { at }]));
        }
        Self {
            severity: Severity::Warning,
            title: format!("{} failed {failures} checks in a row", item.repo()),
            description: "mirrorwatch tries again every pass, and alerts when a check works again."
                .to_owned(),
            fields,
        }
    }

    /// One sync of `repo` found `moves` forced: branches force-pushed, or tags moved off their
    /// history. One card covers them all, a field per ref, with more than fit summed up.
    #[must_use]
    pub fn force_pushed(repo: &RepoName, moves: &[ForcedMove]) -> Self {
        let item = WatchedItem::GitHub(repo.clone());
        let tags = moves
            .iter()
            .filter(|change| change.ref_name.starts_with("refs/tags/"))
            .count();
        let title = match (moves.len(), tags) {
            (1, 1) => format!("A tag on {repo} moved"),
            (all, tags) if all == tags => format!("{tags} tags on {repo} moved"),
            _ => format!("{repo} was force-pushed"),
        };
        let mut snapshots: Vec<String> = Vec::new();
        for change in moves {
            if let Some(snapshot) = &change.kept_in
                && !snapshots.contains(snapshot)
            {
                snapshots.push(snapshot.clone());
            }
        }
        let named: Vec<String> = snapshots.iter().map(|name| format!("`{name}`")).collect();
        let description = match named.len() {
            0 => "The previous history stays in the mirror.".to_owned(),
            1 => format!("The previous history is kept in snapshot {}.", named[0]),
            _ => format!(
                "The previous history is kept in snapshots {}.",
                and_list(&named)
            ),
        };
        let room = MAX_FIELDS - 1;
        let shown = if moves.len() > room {
            room - 1
        } else {
            moves.len()
        };
        let mut fields = vec![site(&item)];
        for change in &moves[..shown] {
            fields.push(move_field(repo, change));
        }
        if shown < moves.len() {
            let rest = u64::try_from(moves.len() - shown).unwrap_or(u64::MAX);
            fields.push(AlertField::new(
                "More",
                vec![Part::Text {
                    text: counted(rest, "more ref", "more refs"),
                }],
            ));
        }
        Self {
            severity: Severity::Warning,
            title,
            description,
            fields,
        }
    }

    /// Free space on the data disk fell below `min_free_gb`.
    #[must_use]
    pub fn low_disk(free_bytes: u64, min_free_gb: u64) -> Self {
        let free = disk_space::gigabytes(free_bytes);
        Self {
            severity: Severity::Critical,
            title: "The data disk is low on space".to_owned(),
            description: format!(
                "Free space is down to {free}, below the {min_free_gb} GB `min_free_gb`. Downloads \
                 that would leave less than `reserve_gb` free are refused."
            ),
            fields: vec![
                AlertField::new("Free", vec![Part::Text { text: free }]),
                AlertField::new(
                    "Alerts below",
                    vec![Part::Text {
                        text: format!("{min_free_gb} GB"),
                    }],
                ),
            ],
        }
    }

    /// Free space on the data disk is back above `min_free_gb`.
    #[must_use]
    pub fn disk_recovered(free_bytes: u64) -> Self {
        let free = disk_space::gigabytes(free_bytes);
        Self {
            severity: Severity::Recovered,
            title: "The data disk has space again".to_owned(),
            description: format!("Free space is back to {free}."),
            fields: vec![AlertField::new("Free", vec![Part::Text { text: free }])],
        }
    }

    /// `mirrorwatch.toml` can't be used, so the last good configuration stays in effect.
    #[must_use]
    pub fn config_error(problem: &str) -> Self {
        Self {
            severity: Severity::Warning,
            title: "The configuration can't be used".to_owned(),
            description: "mirrorwatch keeps the last good one until `mirrorwatch.toml` is fixed."
                .to_owned(),
            fields: vec![AlertField::new(
                "Problem",
                vec![Part::code(&truncate(problem, 1000))],
            )],
        }
    }

    /// Copying stored files to or from the bucket failed `count` times in a row.
    #[must_use]
    pub fn storage_failing(problem: &str, count: u32) -> Self {
        Self {
            severity: Severity::Warning,
            title: "The bucket can't be used".to_owned(),
            description: format!(
                "Copying stored files to or from the bucket failed {count} times in a row. Files \
                 stay on the data disk until it works again; none is deleted before its copy is \
                 confirmed."
            ),
            fields: vec![AlertField::new(
                "Problem",
                vec![Part::code(&truncate(problem, 1000))],
            )],
        }
    }

    /// Copying stored files to or from the bucket works again.
    #[must_use]
    pub fn storage_recovered() -> Self {
        Self {
            severity: Severity::Recovered,
            title: "The bucket works again".to_owned(),
            description: "Stored files are being copied to and from the bucket again.".to_owned(),
            fields: Vec::new(),
        }
    }

    /// The bucket's copy of the stored file `sha256` is missing or damaged, and the data disk
    /// has no other copy.
    #[must_use]
    pub fn cloud_copy_lost(sha256: &str, problem: &str) -> Self {
        Self {
            severity: Severity::Critical,
            title: "A stored file's only copy is damaged".to_owned(),
            description: "The bucket's copy of a stored file is missing or doesn't match, and \
                          the data disk has no other copy. A release file is downloaded again at \
                          its repository's next full release scan, within a day, if GitHub \
                          still has it."
                .to_owned(),
            fields: vec![
                AlertField::new("SHA-256", vec![Part::code(sha256)]),
                AlertField::new("Problem", vec![Part::code(&truncate(problem, 1000))]),
            ],
        }
    }

    /// The sample `mirrorwatch test-alert` sends, at `now`.
    #[must_use]
    pub fn sample(now: Timestamp) -> Self {
        Self {
            severity: Severity::Info,
            title: "Test alert".to_owned(),
            description: "Alerts from mirrorwatch reach this channel. Takedowns, disappearances, \
                          force-pushes and failing checks arrive as cards like this one."
                .to_owned(),
            fields: vec![
                AlertField::new("Version", vec![Part::code(env!("CARGO_PKG_VERSION"))]),
                AlertField::new("Sent", vec![Part::Time { at: now }]),
            ],
        }
    }

    /// The card for an alert queued before cards existed, which holds only `message`: the item's
    /// name as the title, or `mirrorwatch` for a service alert, and the message as the
    /// description.
    #[must_use]
    pub fn legacy(item_key: Option<&str>, message: &str) -> Self {
        let title = item_key
            .and_then(|key| key.split_once(':'))
            .map_or("mirrorwatch", |(_, name)| name);
        Self {
            severity: Severity::Info,
            title: title.to_owned(),
            description: message.to_owned(),
            fields: Vec::new(),
        }
    }

    /// The card stored in an alert's columns, or `None` for an alert from before cards, which
    /// has no title.
    ///
    /// # Errors
    ///
    /// Fails on a severity or fields the database can't hold.
    pub fn from_columns(
        severity: Option<&str>,
        title: Option<String>,
        description: Option<String>,
        fields: Option<&str>,
    ) -> Result<Option<Self>> {
        let Some(title) = title else {
            return Ok(None);
        };
        let fields: Vec<AlertField> = match fields {
            Some(json) => serde_json::from_str(json)?,
            None => Vec::new(),
        };
        Ok(Some(Self {
            severity: Severity::parse(severity.unwrap_or("info"))?,
            title,
            description: description.unwrap_or_default(),
            fields,
        }))
    }

    /// The fields as the database stores them, JSON.
    ///
    /// # Errors
    ///
    /// Fails only if a field can't be written as JSON, which doesn't happen.
    pub fn fields_json(&self) -> Result<String> {
        Ok(serde_json::to_string(&self.fields)?)
    }

    /// The card as Markdown text, for the log and the `message` column, which an alert from
    /// before cards holds alone: the title in bold, the description, then a line per field.
    /// Times read as RFC 3339.
    #[must_use]
    pub fn summary(&self) -> String {
        let mut lines = vec![format!("**{}**", self.title)];
        if !self.description.trim().is_empty() {
            lines.push(self.description.clone());
        }
        for field in &self.fields {
            let value: String = field.value.iter().map(Part::plain).collect();
            lines.push(format!("{}: {value}", field.name));
        }
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> RepoName {
        RepoName::try_new("example-org/tool").unwrap()
    }

    fn github() -> WatchedItem {
        WatchedItem::GitHub(repo())
    }

    fn moved(ref_name: &str, dropped: Option<usize>, kept_in: &str) -> ForcedMove {
        ForcedMove {
            ref_name: ref_name.to_owned(),
            from: "1111111111111111111111111111111111111111".to_owned(),
            to: "2222222222222222222222222222222222222222".to_owned(),
            dropped,
            kept_in: Some(kept_in.to_owned()),
        }
    }

    #[test]
    fn a_takedown_names_the_item_links_its_site_and_says_what_is_kept() {
        let last = Timestamp::from_unix(1_796_150_806).unwrap();
        let card = AlertCard::taken_down(
            &github(),
            Some("Reason: dmca. Notice: https://example.invalid/notice"),
            Kept {
                versions: 3,
                files: 1,
            },
            Some(last),
        );
        assert_eq!(card.severity, Severity::Critical, "a takedown is critical");
        assert_eq!(card.title, "example-org/tool was taken down", "the title");
        assert!(card.description.contains("Reason: dmca."), "the detail");
        let names: Vec<&str> = card
            .fields
            .iter()
            .map(|field| field.name.as_str())
            .collect();
        assert_eq!(names, ["Site", "Kept", "Last kept"], "the fields, in order");
        assert_eq!(
            card.fields[0].value,
            [Part::link(
                "github.com/example-org/tool",
                "https://github.com/example-org/tool"
            )],
            "the site link"
        );
        assert_eq!(
            card.fields[1].value,
            [Part::text("3 snapshots, 1 release file")],
            "what is kept"
        );
        assert_eq!(
            card.fields[2].value,
            [Part::Time { at: last }],
            "the last copy is a time, not text"
        );
    }

    #[test]
    fn a_model_that_was_never_kept_says_so() {
        let model = WatchedItem::HuggingFace(RepoName::try_new("example-lab/tiny").unwrap());
        let card = AlertCard::gone(
            &model,
            Kept {
                versions: 0,
                files: 0,
            },
            None,
        );
        assert_eq!(card.title, "example-lab/tiny is gone", "the title");
        assert_eq!(
            card.fields[0].value,
            [Part::link(
                "huggingface.co/example-lab/tiny",
                "https://huggingface.co/example-lab/tiny"
            )],
            "the Hub's page"
        );
        assert_eq!(
            card.fields[1].value,
            [Part::text("nothing")],
            "nothing kept"
        );
        assert_eq!(
            card.fields[2].value,
            [Part::text("never; no copy was kept")],
            "no last copy"
        );
    }

    #[test]
    fn failing_quotes_one_line_of_the_error_as_code() {
        let since = Timestamp::from_unix(1_796_000_000).unwrap();
        let error = format!("git failed\n  {}", "x".repeat(400));
        let card = AlertCard::failing(&github(), 3, &error, Some(since));
        assert_eq!(card.severity, Severity::Warning, "failing is a warning");
        assert_eq!(
            card.title, "example-org/tool failed 3 checks in a row",
            "the title"
        );
        let Part::Code { text } = &card.fields[1].value[0] else {
            panic!("the error is code: {card:?}");
        };
        assert!(text.starts_with("git failed x"), "one line: {text}");
        assert_eq!(text.chars().count(), ERROR_CHARACTERS, "cut: {text}");
        assert!(text.ends_with('…'), "marked as cut: {text}");
        assert_eq!(
            card.fields[2].value,
            [Part::Time { at: since }],
            "failing since"
        );
    }

    #[test]
    fn a_force_push_lists_each_ref_with_a_compare_page() {
        let card = AlertCard::force_pushed(
            &repo(),
            &[
                moved("refs/heads/main", Some(2), "20261201T184646Z"),
                moved("refs/heads/release/1.x", Some(51), "20261201T184646Z"),
                moved("refs/tags/v1", None, "20261130T000000Z"),
            ],
        );
        assert_eq!(
            card.severity,
            Severity::Warning,
            "a force-push is a warning"
        );
        assert_eq!(
            card.title, "example-org/tool was force-pushed",
            "branches moved"
        );
        assert_eq!(
            card.description,
            "The previous history is kept in snapshots `20261201T184646Z` and \
             `20261130T000000Z`.",
            "each snapshot once"
        );
        let main = &card.fields[1];
        assert_eq!(main.name, "main", "the short ref name");
        assert_eq!(
            main.value,
            [
                Part::code("1111111"),
                Part::text(" → "),
                Part::code("2222222"),
                Part::text(" · 2 commits dropped"),
            ],
            "old and new ids and the count"
        );
        assert_eq!(
            main.dashboard.as_ref().map(|link| link.path.as_str()),
            Some(
                "/items/github/example-org/tool/compare?ref=refs%2Fheads%2Fmain\
                 &from=1111111111111111111111111111111111111111\
                 &to=2222222222222222222222222222222222222222"
            ),
            "the dashboard's compare view of the move"
        );
        assert_eq!(
            card.fields[2].value[3],
            Part::text(" · 50+ commits dropped"),
            "a count past the limit"
        );
        assert_eq!(card.fields[3].name, "v1", "a tag's short name");
        assert_eq!(card.fields[3].value.len(), 3, "no count when git had none");
    }

    #[test]
    fn a_moved_tag_is_not_called_a_force_push() {
        let one = AlertCard::force_pushed(&repo(), &[moved("refs/tags/v1", Some(1), "s")]);
        assert_eq!(one.title, "A tag on example-org/tool moved", "one tag");
        assert_eq!(
            one.fields[1].value[3],
            Part::text(" · 1 commit dropped"),
            "one commit"
        );
        let two = AlertCard::force_pushed(
            &repo(),
            &[
                moved("refs/tags/v1", Some(1), "s"),
                moved("refs/tags/v2", Some(1), "s"),
            ],
        );
        assert_eq!(two.title, "2 tags on example-org/tool moved", "two tags");
    }

    #[test]
    fn a_force_push_of_many_refs_stays_within_discords_fields() {
        let moves: Vec<ForcedMove> = (0..40)
            .map(|index| moved(&format!("refs/heads/b{index}"), Some(1), "s"))
            .collect();
        let card = AlertCard::force_pushed(&repo(), &moves);
        assert_eq!(card.fields.len(), MAX_FIELDS, "at most 25 fields");
        let last = card.fields.last().unwrap();
        assert_eq!(last.name, "More", "the rest summed up");
        assert_eq!(last.value, [Part::text("17 more refs")], "40 - 23 shown");
    }

    #[test]
    fn cards_round_trip_through_the_database_columns() {
        let card = AlertCard::failing(
            &github(),
            4,
            "boom",
            Some(Timestamp::from_unix(1_796_000_000).unwrap()),
        );
        let fields = card.fields_json().unwrap();
        assert!(
            fields.contains(r#""type":"time","at":"2026-11-30T00:53:20Z""#),
            "a time is stored as RFC 3339, not Discord markup: {fields}"
        );
        let read = AlertCard::from_columns(
            Some(card.severity.as_str()),
            Some(card.title.clone()),
            Some(card.description.clone()),
            Some(&fields),
        )
        .unwrap();
        assert_eq!(read, Some(card), "the card reads back");
        assert_eq!(
            AlertCard::from_columns(None, None, None, None).unwrap(),
            None,
            "an alert from before cards has none"
        );
        assert!(
            AlertCard::from_columns(Some("loud"), Some("t".to_owned()), None, None).is_err(),
            "an unknown severity fails"
        );
    }

    #[test]
    fn the_summary_is_plain_markdown_without_discord_markup() {
        let card = AlertCard::taken_down(
            &github(),
            Some("Reason: dmca."),
            Kept {
                versions: 1,
                files: 0,
            },
            Some(Timestamp::from_unix(1_796_150_806).unwrap()),
        );
        assert_eq!(
            card.summary(),
            "**example-org/tool was taken down**\nReason: dmca.\n\
             Site: https://github.com/example-org/tool\nKept: 1 snapshot\n\
             Last kept: 2026-12-01T18:46:46Z",
            "the summary"
        );
    }

    #[test]
    fn a_legacy_alert_keeps_its_message_as_the_description() {
        let card = AlertCard::legacy(Some("github:example-org/tool"), "**x** was taken down.");
        assert_eq!(card.title, "example-org/tool", "the item's name");
        assert_eq!(card.severity, Severity::Info, "no severity was recorded");
        assert_eq!(card.description, "**x** was taken down.", "the old message");
        assert_eq!(
            AlertCard::legacy(None, "disk").title,
            "mirrorwatch",
            "a service alert"
        );
    }

    #[test]
    fn item_pages_come_from_item_keys_only() {
        assert_eq!(
            item_page("github:example-org/tool").as_deref(),
            Some("/items/github/example-org/tool"),
            "a repository"
        );
        assert_eq!(
            item_page("huggingface:example-lab/tiny").as_deref(),
            Some("/items/huggingface/example-lab/tiny"),
            "a model"
        );
        assert_eq!(item_page("disk"), None, "not an item");
    }

    #[test]
    fn truncation_counts_characters_not_bytes() {
        assert_eq!(truncate("héllo", 5), "héllo", "fits");
        assert_eq!(
            truncate("héllo wörld", 6),
            "héllo…",
            "cut to six characters"
        );
    }
}
