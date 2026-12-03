//! Sends alerts to a Discord channel through a webhook, each as one Components V2 card: the
//! title and description beside the logo, a divider, the fields as `**Name** value` lines, and a
//! footer with the time.

use std::error;
use std::fmt::{self, Debug, Display, Formatter};
use std::time::Duration;

use anyhow::{Result, bail};
use futures::future::BoxFuture;
use reqwest::header::{HeaderMap, RETRY_AFTER};
use reqwest::{Client, StatusCode, Url};
use serde_json::{Value, json};
use tokio::time;

use crate::alert_card::{self, AlertCard, AlertField, Part, Severity};
use crate::timestamp::Timestamp;

/// The logo's path in the repository. Discord fetches it from `main` by URL for the avatar and
/// the thumbnail, so alerts need no upload and work from a server only the tailnet reaches.
/// Messages already posted keep pointing at it, so it must not move.
pub const LOGO_PATH: &str = "crates/mirrorwatch_core/assets/mirrorwatch.png";

/// Where Discord fetches the logo, [`LOGO_PATH`] on `main`.
pub const LOGO_URL: &str = "https://raw.githubusercontent.com/265866/mirrorwatch/main/crates/mirrorwatch_core/assets/mirrorwatch.png";

/// The most attempts at one message, the first included.
const MAX_ATTEMPTS: u32 = 4;

/// The most time spent waiting between attempts at one message, so a run of 429s can't hold the
/// queue for minutes.
const MAX_WAIT: Duration = Duration::from_mins(1);

/// The wait before the second attempt after a network error or a 5xx; it doubles each time.
const BACKOFF: Duration = Duration::from_secs(2);

/// The longest one post may take.
const SEND_TIMEOUT: Duration = Duration::from_secs(15);

/// Components V2 component types.
const SECTION: u8 = 9;
const TEXT_DISPLAY: u8 = 10;
const THUMBNAIL: u8 = 11;
const SEPARATOR: u8 = 14;
const CONTAINER: u8 = 17;

/// The message flag that marks a message made only of components.
const COMPONENTS_V2: u32 = 1 << 15;

/// Discord's limit on the text of all of a message's components together.
const MAX_TEXT: usize = 4000;
const MAX_TITLE: usize = 256;
const MAX_DESCRIPTION: usize = 2000;
const MAX_FIELD_NAME: usize = 256;
const MAX_FIELD_VALUE: usize = 1024;
const MAX_FIELDS: usize = 25;

/// How the webhook waits before a retry: `tokio::time::sleep`, or a test's own clock.
pub type Wait = Box<dyn Fn(Duration) -> BoxFuture<'static, ()> + Send + Sync>;

/// A Discord webhook. Its URL is a credential, so no error or log line includes it.
pub struct DiscordWebhook {
    http: Client,
    url: String,
    dashboard_url: Option<String>,
    wait: Wait,
}

impl Debug for DiscordWebhook {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiscordWebhook")
            .field("dashboard_url", &self.dashboard_url)
            .finish_non_exhaustive()
    }
}

/// Discord refused the card itself: a 400 with code 50035, Invalid Form Body. Sending it again
/// won't help, but other cards can still go. Other 400s, such as a forum webhook without a
/// `thread_id` (220001), refuse every card.
#[must_use]
#[derive(Debug, Clone, Copy)]
pub struct CardRefused;

/// Discord's error code for a request body it can't accept.
const INVALID_FORM_BODY: i64 = 50035;

impl Display for CardRefused {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str("Discord refused the card")
    }
}

impl error::Error for CardRefused {}

/// Why a post failed, and whether another attempt could work.
#[derive(Debug)]
struct Failure {
    error: anyhow::Error,
    retry: bool,
    retry_after: Option<Duration>,
}

/// One alert to send: the card, the item it's about, and when it was raised.
#[derive(Debug, Clone, Copy)]
pub struct Delivery<'alert> {
    /// What it says.
    pub card: &'alert AlertCard,
    /// The item's key, such as `github:owner/name`, or `None` for a service alert.
    pub item_key: Option<&'alert str>,
    /// When it was queued, which the footer shows.
    pub created_at: Timestamp,
}

impl DiscordWebhook {
    /// A webhook at `url`, which waits with `tokio::time::sleep` and links no dashboard.
    #[must_use]
    pub fn new(http: Client, url: String) -> Self {
        Self {
            http,
            url,
            dashboard_url: None,
            wait: Box::new(|duration| Box::pin(time::sleep(duration))),
        }
    }

    /// Links each item card to the dashboard at `url`, such as `http://host:3006`.
    #[must_use]
    pub fn with_dashboard(mut self, url: Option<String>) -> Self {
        self.dashboard_url = url;
        self
    }

    /// Waits between attempts with `wait` instead of sleeping.
    #[must_use]
    pub fn with_wait(mut self, wait: Wait) -> Self {
        self.wait = wait;
        self
    }

    /// Posts `delivery` as one card. Retries a network error, a 5xx or a 429, up to four
    /// attempts and a minute of waiting in all, honoring Discord's `retry_after`.
    ///
    /// # Errors
    ///
    /// Fails when the webhook URL isn't one, Discord refuses the card, or the retries run out.
    pub async fn send(&self, delivery: Delivery<'_>) -> Result<()> {
        let body = payload(delivery, self.dashboard_url.as_deref());
        let target = self.target()?;
        let mut waited = Duration::ZERO;
        let mut attempt = 1;
        loop {
            let failure = match self.post(&target, &body).await {
                Ok(()) => return Ok(()),
                Err(failure) => failure,
            };
            let Some(wait) = retry_wait(attempt, &failure, waited) else {
                return Err(failure.error);
            };
            tracing::debug!(
                attempt,
                seconds = wait.as_secs_f64(),
                error = format!("{:#}", failure.error),
                "retrying an alert"
            );
            waited += wait;
            (self.wait)(wait).await;
            attempt += 1;
        }
    }

    /// Posts `delivery` once, without retrying, for `mirrorwatch test-alert`.
    ///
    /// # Errors
    ///
    /// Fails when the webhook URL isn't one, or Discord can't be reached or refuses the card.
    pub async fn send_once(&self, delivery: Delivery<'_>) -> Result<()> {
        let body = payload(delivery, self.dashboard_url.as_deref());
        let target = self.target()?;
        self.post(&target, &body)
            .await
            .map_err(|failure| failure.error)
    }

    /// The webhook URL with `wait=true&with_components=true`, which a channel webhook needs to
    /// accept components, after any query it already has, such as `thread_id`.
    fn target(&self) -> Result<Url> {
        let Ok(mut url) = Url::parse(&self.url) else {
            bail!("DISCORD_WEBHOOK_URL isn't a URL");
        };
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(key, _)| key != "wait" && key != "with_components")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(&kept)
            .append_pair("wait", "true")
            .append_pair("with_components", "true");
        Ok(url)
    }

    async fn post(&self, target: &Url, body: &Value) -> Result<(), Failure> {
        let response = match self
            .http
            .post(target.clone())
            .timeout(SEND_TIMEOUT)
            .json(body)
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => {
                return Err(Failure {
                    error: anyhow::Error::new(error.without_url())
                        .context("couldn't reach Discord"),
                    retry: true,
                    retry_after: None,
                });
            }
        };
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let headers = response.headers().clone();
        let answer: Value = response
            .bytes()
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or(Value::Null);
        let said = answer
            .get("message")
            .and_then(Value::as_str)
            .map_or_else(String::new, |message| {
                format!(": {}", alert_card::truncate(message, 200))
            });
        let error = anyhow::anyhow!("Discord answered {status}{said}");
        Err(if status == StatusCode::TOO_MANY_REQUESTS {
            Failure {
                error,
                retry: true,
                retry_after: Some(retry_after(&headers, &answer)),
            }
        } else if status == StatusCode::BAD_REQUEST
            && answer.get("code").and_then(Value::as_i64) == Some(INVALID_FORM_BODY)
        {
            Failure {
                error: error.context(CardRefused),
                retry: false,
                retry_after: None,
            }
        } else {
            Failure {
                error,
                retry: status.is_server_error(),
                retry_after: None,
            }
        })
    }
}

/// Posts [`AlertCard::sample`] to the webhook at `url` once, outside the queue, for
/// `mirrorwatch test-alert`.
///
/// # Errors
///
/// Fails as [`DiscordWebhook::send_once`] does, or when the HTTP client can't be built. No error
/// holds the URL.
pub async fn send_sample(url: String, now: Timestamp) -> Result<()> {
    let http = Client::builder()
        .user_agent(concat!("mirrorwatch/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(SEND_TIMEOUT)
        .build()?;
    let card = AlertCard::sample(now);
    DiscordWebhook::new(http, url)
        .send_once(Delivery {
            card: &card,
            item_key: None,
            created_at: now,
        })
        .await
}

/// How long to wait before attempt `attempt + 1`, or `None` to give up: after an error that
/// another attempt can't fix, the fourth attempt, or a wait past a minute in all.
fn retry_wait(attempt: u32, failure: &Failure, waited: Duration) -> Option<Duration> {
    if !failure.retry || attempt >= MAX_ATTEMPTS {
        return None;
    }
    let wait = failure
        .retry_after
        .unwrap_or_else(|| BACKOFF.saturating_mul(1 << (attempt - 1)));
    (waited.saturating_add(wait) <= MAX_WAIT).then_some(wait)
}

/// The wait a 429 asks for: the body's `retry_after` in seconds, else the `Retry-After` header,
/// else a second.
fn retry_after(headers: &HeaderMap, answer: &Value) -> Duration {
    let header = headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<f64>().ok());
    let seconds = answer
        .get("retry_after")
        .and_then(Value::as_f64)
        .or(header)
        .filter(|seconds| *seconds > 0.0)
        .unwrap_or(1.0)
        .min(86_400.0);
    Duration::try_from_secs_f64(seconds).unwrap_or(Duration::from_secs(1))
}

/// The accent color of a severity.
fn color(severity: Severity) -> u32 {
    match severity {
        Severity::Critical => 0xef_44_44,
        Severity::Warning => 0xf5_9e_0b,
        Severity::Recovered => 0x22_c5_5e,
        Severity::Info => 0x3b_82_f6,
    }
}

/// `text` with Discord's Markdown characters escaped and line breaks turned into spaces, so it
/// shows as written.
fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\n' | '\r' => escaped.push(' '),
            '\\' | '*' | '_' | '~' | '`' | '|' | '<' | '>' | '[' | ']' => {
                escaped.push('\\');
                escaped.push(c);
            }
            _ => escaped.push(c),
        }
    }
    escaped
}

/// A URL that a Markdown link can hold: with no space or parenthesis to end it early.
fn link_target(url: &str) -> String {
    let mut safe = String::with_capacity(url.len());
    for c in url.chars() {
        match c {
            ' ' => safe.push_str("%20"),
            '(' => safe.push_str("%28"),
            ')' => safe.push_str("%29"),
            _ => safe.push(c),
        }
    }
    safe
}

/// One part of a field's value as Discord Markdown. A time is relative, such as "3 hours ago",
/// in each reader's own language.
fn render_part(part: &Part) -> String {
    match part {
        Part::Text { text } => escape(text),
        Part::Code { text } => {
            let line: Vec<&str> = text.lines().collect();
            let line = line.join(" ");
            if line.contains('`') {
                format!("`` {line} ``")
            } else {
                format!("`{line}`")
            }
        }
        Part::Link { label, url } => format!("[{}]({})", escape(label), link_target(url)),
        Part::Time { at } => format!("<t:{}:R>", at.unix()),
    }
}

/// A field as one `**Name** value` line, with its dashboard link when the dashboard is known.
fn render_field(field: &AlertField, dashboard_url: Option<&str>) -> String {
    let name = escape(&alert_card::truncate(&field.name, MAX_FIELD_NAME));
    let value: String = field.value.iter().map(render_part).collect();
    let link = match (&field.dashboard, dashboard_url) {
        (Some(page), Some(base)) => format!(
            " · [{}]({})",
            escape(&page.label),
            link_target(&format!("{base}{}", page.path))
        ),
        _ => String::new(),
    };
    let room = MAX_FIELD_VALUE.saturating_sub(link.chars().count());
    format!("**{name}** {}{link}", alert_card::truncate(&value, room))
}

fn text_display(content: &str) -> Value {
    json!({ "type": TEXT_DISPLAY, "content": content })
}

/// The JSON Discord gets for `delivery`, laid out as one card. With `dashboard_url`, an item's
/// card ends with a link to its page there, and a field with a dashboard page links it.
#[must_use]
pub fn payload(delivery: Delivery<'_>, dashboard_url: Option<&str>) -> Value {
    let card = delivery.card;
    let title = format!(
        "### {}",
        escape(&alert_card::truncate(&card.title, MAX_TITLE))
    );
    let description = alert_card::truncate(&card.description, MAX_DESCRIPTION);
    let footer = format!("-# mirrorwatch · <t:{}:f>", delivery.created_at.unix());
    let open = dashboard_url
        .zip(delivery.item_key.and_then(alert_card::item_page))
        .map(|(base, page)| {
            format!(
                "[Open in mirrorwatch]({})",
                link_target(&format!("{base}{page}"))
            )
        });

    let mut header = vec![text_display(&title)];
    if !description.trim().is_empty() {
        header.push(text_display(&description));
    }
    let mut components = vec![
        json!({
            "type": SECTION,
            "components": header,
            "accessory": { "type": THUMBNAIL, "media": { "url": LOGO_URL } },
        }),
        json!({ "type": SEPARATOR, "divider": true, "spacing": 1 }),
    ];
    let used = [&title, &description, &footer]
        .iter()
        .map(|text| text.chars().count())
        .sum::<usize>()
        + open.as_ref().map_or(0, |open| open.chars().count() + 1);
    let lines: Vec<String> = card
        .fields
        .iter()
        .take(MAX_FIELDS)
        .map(|field| render_field(field, dashboard_url))
        .collect();
    let mut body = alert_card::truncate(&lines.join("\n"), MAX_TEXT.saturating_sub(used));
    if let Some(open) = &open {
        if !body.is_empty() {
            body.push('\n');
        }
        body.push_str(open);
    }
    if !body.is_empty() {
        components.push(text_display(&body));
    }
    components.push(text_display(&footer));
    json!({
        "username": "mirrorwatch",
        "avatar_url": LOGO_URL,
        "flags": COMPONENTS_V2,
        "components": [{
            "type": CONTAINER,
            "accent_color": color(card.severity),
            "components": components,
        }],
        "allowed_mentions": { "parse": [] },
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::alert_card::{ForcedMove, Kept};
    use crate::repo_name::RepoName;
    use crate::watched_item::WatchedItem;

    fn moment() -> Timestamp {
        Timestamp::from_unix(1_796_150_806).unwrap()
    }

    fn item() -> WatchedItem {
        WatchedItem::GitHub(RepoName::try_new("example-org/tool").unwrap())
    }

    fn deliver(card: &AlertCard) -> Delivery<'_> {
        Delivery {
            card,
            item_key: Some("github:example-org/tool"),
            created_at: moment(),
        }
    }

    /// Every text display's content, in order.
    fn texts(payload: &Value) -> Vec<String> {
        let mut found = Vec::new();
        collect(&payload["components"], &mut found);
        found
    }

    fn collect(components: &Value, found: &mut Vec<String>) {
        for component in components.as_array().into_iter().flatten() {
            if component["type"] == TEXT_DISPLAY {
                found.push(component["content"].as_str().unwrap().to_owned());
            }
            collect(&component["components"], found);
        }
    }

    fn total_text(payload: &Value) -> usize {
        texts(payload).iter().map(|text| text.chars().count()).sum()
    }

    #[test]
    fn a_card_has_the_taproot_layout() {
        let card = AlertCard::taken_down(
            &item(),
            Some("Reason: dmca."),
            Kept {
                versions: 2,
                files: 0,
            },
            Some(moment()),
        );
        let payload = payload(deliver(&card), None);
        assert_eq!(payload["username"], "mirrorwatch", "the name");
        assert_eq!(payload["avatar_url"], LOGO_URL, "the logo as avatar");
        assert_eq!(payload["flags"], 32_768, "Components V2");
        assert_eq!(
            payload["allowed_mentions"],
            json!({ "parse": [] }),
            "nothing pings"
        );
        assert!(payload.get("content").is_none(), "no plain content");
        let container = &payload["components"][0];
        assert_eq!(container["type"], CONTAINER, "one container");
        assert_eq!(
            payload["components"].as_array().unwrap().len(),
            1,
            "only one"
        );
        assert_eq!(container["accent_color"], 0xef_44_44, "critical is red");
        let inner = container["components"].as_array().unwrap();
        let types: Vec<&Value> = inner.iter().map(|component| &component["type"]).collect();
        assert_eq!(
            types,
            [SECTION, SEPARATOR, TEXT_DISPLAY, TEXT_DISPLAY],
            "section, divider, fields, footer"
        );
        assert_eq!(
            inner[0]["components"],
            json!([
                { "type": 10, "content": "### example-org/tool was taken down" },
                { "type": 10, "content": "Reason: dmca." },
            ]),
            "the title and description"
        );
        assert_eq!(
            inner[0]["accessory"],
            json!({ "type": 11, "media": { "url": LOGO_URL } }),
            "the logo beside them"
        );
        assert_eq!(
            inner[1],
            json!({ "type": 14, "divider": true, "spacing": 1 }),
            "a divider"
        );
        assert_eq!(
            inner[2]["content"],
            "**Site** [github.com/example-org/tool](https://github.com/example-org/tool)\n\
             **Kept** 2 snapshots\n**Last kept** <t:1796150806:R>",
            "the fields, a time as Discord's relative time"
        );
        assert_eq!(
            inner[3]["content"], "-# mirrorwatch · <t:1796150806:f>",
            "the footer with the alert's time"
        );
    }

    #[test]
    fn each_severity_has_its_color() {
        let mut card = AlertCard::kept_again(&item());
        for (severity, expected) in [
            (Severity::Critical, 0xef_44_44),
            (Severity::Warning, 0xf5_9e_0b),
            (Severity::Recovered, 0x22_c5_5e),
            (Severity::Info, 0x3b_82_f6),
        ] {
            card.severity = severity;
            assert_eq!(
                payload(deliver(&card), None)["components"][0]["accent_color"],
                expected,
                "{severity:?}"
            );
        }
    }

    #[test]
    fn plain_text_is_escaped_and_description_markdown_is_not() {
        let card = AlertCard {
            severity: Severity::Info,
            title: "a_b *c* <t:1:R> @everyone".to_owned(),
            description: "**bold** stays".to_owned(),
            fields: vec![AlertField::new(
                "Problem",
                vec![Part::text("x`y"), Part::code("has ` tick")],
            )],
        };
        let shown = texts(&payload(deliver(&card), None));
        assert_eq!(
            shown[0], "### a\\_b \\*c\\* \\<t:1:R\\> @everyone",
            "the title shows as written"
        );
        assert_eq!(shown[1], "**bold** stays", "the description is Markdown");
        assert_eq!(
            shown[2], "**Problem** x\\`y`` has ` tick ``",
            "a backtick can't end the code early"
        );
    }

    #[test]
    fn times_are_discord_markup_only_in_the_payload() {
        let card = AlertCard::failing(&item(), 3, "boom", Some(moment()));
        let shown = texts(&payload(deliver(&card), None)).join("\n");
        assert!(
            shown.contains("**Failing since** <t:1796150806:R>"),
            "relative time in Discord: {shown}"
        );
        assert!(
            !card.summary().contains("<t:") && !card.fields_json().unwrap().contains("<t:"),
            "nothing else holds Discord's markup"
        );
    }

    #[test]
    fn long_text_is_cut_by_characters_within_every_limit() {
        let card = AlertCard {
            severity: Severity::Warning,
            title: "é".repeat(400),
            description: "ü".repeat(3000),
            fields: (0..40)
                .map(|index| {
                    AlertField::new(&format!("f{index}"), vec![Part::text(&"v".repeat(2000))])
                })
                .collect(),
        };
        let payload = payload(deliver(&card), None);
        let shown = texts(&payload);
        assert_eq!(
            shown[0].chars().count(),
            4 + MAX_TITLE,
            "the title, after `### `"
        );
        assert!(shown[0].ends_with("é…"), "cut with an ellipsis");
        assert_eq!(shown[1].chars().count(), MAX_DESCRIPTION, "the description");
        let first_field = shown[2].lines().next().unwrap();
        assert_eq!(
            first_field.chars().count(),
            "**f0** ".len() + MAX_FIELD_VALUE,
            "a field's value"
        );
        assert_eq!(total_text(&payload), MAX_TEXT, "4000 characters in all");
        assert!(shown[2].ends_with('…'), "the fields are cut last");
        assert!(
            shown[3].starts_with("-# mirrorwatch"),
            "the footer survives"
        );
        assert!(shown[2].lines().count() <= MAX_FIELDS, "at most 25 fields");
    }

    #[test]
    fn the_dashboard_links_its_pages_when_it_is_known() {
        let repo = RepoName::try_new("example-org/tool").unwrap();
        let card = AlertCard::force_pushed(
            &repo,
            &[ForcedMove {
                ref_name: "refs/heads/main".to_owned(),
                from: "1".repeat(40),
                to: "2".repeat(40),
                dropped: Some(2),
                kept_in: Some("20261201T184646Z".to_owned()),
            }],
        );
        let without = texts(&payload(deliver(&card), None)).join("\n");
        assert!(
            !without.contains("mirrorwatch]") && !without.contains("compare"),
            "no dashboard link without `dashboard_url`: {without}"
        );
        let with = texts(&payload(
            deliver(&card),
            Some("http://mw.example.ts.net:3006"),
        ));
        assert!(
            with[2].contains(&format!(
                "**main** `1111111` → `2222222` · 2 commits dropped · \
                 [Compare](http://mw.example.ts.net:3006/items/github/example-org/tool/compare\
                 ?ref=refs%2Fheads%2Fmain&from={}&to={})",
                "1".repeat(40),
                "2".repeat(40)
            )),
            "the ref links its compare view: {}",
            with[2]
        );
        assert!(
            with[2].ends_with(
                "\n[Open in mirrorwatch](http://mw.example.ts.net:3006/items/github/example-org/tool)"
            ),
            "the card ends with the item's page: {}",
            with[2]
        );
        let service = AlertCard::disk_recovered(60_000_000_000);
        let service = payload(
            Delivery {
                card: &service,
                item_key: None,
                created_at: moment(),
            },
            Some("http://mw.example.ts.net:3006"),
        );
        assert!(
            !texts(&service).join("\n").contains("Open in mirrorwatch"),
            "a service alert has no item page"
        );
    }

    #[test]
    fn the_target_keeps_the_webhooks_own_query() {
        let target = |url: &str| {
            DiscordWebhook::new(Client::new(), url.to_owned())
                .target()
                .map(|url| url.to_string())
        };
        assert_eq!(
            target("https://discord.example/api/webhooks/1/token").unwrap(),
            "https://discord.example/api/webhooks/1/token?wait=true&with_components=true",
            "the query Components V2 needs"
        );
        assert_eq!(
            target("https://discord.example/api/webhooks/1/token?thread_id=7&wait=false").unwrap(),
            "https://discord.example/api/webhooks/1/token?thread_id=7&wait=true&with_components=true",
            "the thread stays; `wait` is replaced"
        );
        let error = target("not a url with a token-like-secret").unwrap_err();
        assert!(
            !format!("{error:#}").contains("secret"),
            "the error leaves the URL out: {error:#}"
        );
    }

    fn retryable(retry_after: Option<Duration>) -> Failure {
        Failure {
            error: anyhow::anyhow!("x"),
            retry: true,
            retry_after,
        }
    }

    #[test]
    fn retries_back_off_honor_retry_after_and_stop() {
        let server_error = retryable(None);
        assert_eq!(
            retry_wait(1, &server_error, Duration::ZERO),
            Some(Duration::from_secs(2)),
            "2 s after the first attempt"
        );
        assert_eq!(
            retry_wait(2, &server_error, Duration::from_secs(2)),
            Some(Duration::from_secs(4)),
            "then 4 s"
        );
        assert_eq!(
            retry_wait(4, &server_error, Duration::ZERO),
            None,
            "no fifth attempt"
        );
        assert_eq!(
            retry_wait(
                1,
                &Failure {
                    retry: false,
                    ..retryable(None)
                },
                Duration::ZERO
            ),
            None,
            "a refusal isn't retried"
        );
        let slow_down = retryable(Some(Duration::from_millis(1500)));
        assert_eq!(
            retry_wait(1, &slow_down, Duration::ZERO),
            Some(Duration::from_millis(1500)),
            "Discord's own wait"
        );
        assert_eq!(
            retry_wait(
                2,
                &retryable(Some(Duration::from_secs(50))),
                Duration::from_secs(20)
            ),
            None,
            "past a minute of waiting in all"
        );
    }

    #[test]
    fn retry_after_reads_the_body_then_the_header() {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, "3".parse().unwrap());
        assert_eq!(
            retry_after(&headers, &json!({ "retry_after": 0.25 })),
            Duration::from_millis(250),
            "the body first"
        );
        assert_eq!(
            retry_after(&headers, &Value::Null),
            Duration::from_secs(3),
            "then the header"
        );
        assert_eq!(
            retry_after(&HeaderMap::new(), &json!({ "retry_after": -1 })),
            Duration::from_secs(1),
            "a second when neither makes sense"
        );
        assert_eq!(
            retry_after(&HeaderMap::new(), &json!({ "retry_after": 1e300 })),
            Duration::from_hours(24),
            "a huge value is capped"
        );
    }

    #[test]
    fn the_logo_url_points_at_the_committed_png() {
        assert_eq!(
            LOGO_URL,
            format!("https://raw.githubusercontent.com/265866/mirrorwatch/main/{LOGO_PATH}"),
            "the URL is the path on main"
        );
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let png = fs::read(root.join(LOGO_PATH)).expect("the logo is committed at LOGO_PATH");
        assert_eq!(png[..8], *b"\x89PNG\r\n\x1a\n", "a PNG");
        assert_eq!(&png[12..16], b"IHDR", "its header first");
        assert_eq!(
            [&png[16..20], &png[20..24]],
            [256_u32.to_be_bytes(), 256_u32.to_be_bytes()],
            "256 by 256 pixels"
        );
    }

    /// The value of `attribute` on `IconMark`'s line of `icons.tsx`, between `open` and `close`.
    fn mark_attribute<'a>(line: &'a str, attribute: &str, open: char, close: char) -> &'a str {
        let start = line
            .find(&format!("{attribute}={open}"))
            .unwrap_or_else(|| panic!("IconMark has {attribute}: {line}"))
            + attribute.len()
            + 2;
        let length = line[start..].find(close).expect("the value ends");
        &line[start..start + length]
    }

    #[test]
    fn the_logo_is_the_brand_mark() {
        let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let icons =
            fs::read_to_string(crate_dir.join("../mirrorwatch/web/src/components/icons.tsx"))
                .expect("the web UI's icons");
        let line = icons
            .lines()
            .find(|line| line.starts_with("export const IconMark"))
            .expect("IconMark is defined on one line");
        let svg =
            fs::read_to_string(crate_dir.join("assets/mirrorwatch.svg")).expect("the logo's SVG");
        let rerender =
            "run `bun crates/mirrorwatch/web/scripts/render-logo.tsx` and commit both files";
        for expected in [
            format!("d=\"{}\"", mark_attribute(line, "d", '"', '"')),
            format!(
                "stroke-width=\"{}\"",
                mark_attribute(line, "strokeWidth", '{', '}')
            ),
        ] {
            assert!(
                svg.contains(&expected),
                "the logo was rendered from another mark than IconMark's {expected}; {rerender}"
            );
        }
    }
}
