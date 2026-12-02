//! Sends alerts to a Discord channel through a webhook.

use std::fmt::{self, Debug, Formatter};
use std::time::Duration;

use anyhow::{Result, bail};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::time;

/// The most characters a Discord message holds.
const MAX_CHARACTERS: usize = 2000;

/// The longest mirrorwatch waits when Discord asks it to slow down.
const MAX_RETRY_WAIT: Duration = Duration::from_secs(60);

/// A Discord webhook. Its URL is a credential, so no error or log line includes it.
#[derive(Clone)]
pub struct DiscordWebhook {
    http: Client,
    url: String,
}

impl Debug for DiscordWebhook {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiscordWebhook").finish_non_exhaustive()
    }
}

impl DiscordWebhook {
    /// A webhook at `url`.
    #[must_use]
    pub fn new(http: Client, url: String) -> Self {
        Self { http, url }
    }

    /// Posts `message`, cut to Discord's limit, with every mention turned off. Waits and retries
    /// up to three times when Discord answers 429.
    ///
    /// # Errors
    ///
    /// Fails on a network error, a refused webhook, or a fourth 429.
    pub async fn send(&self, message: &str) -> Result<()> {
        let content: String = message.chars().take(MAX_CHARACTERS).collect();
        let body = json!({
            "username": "mirrorwatch",
            "content": content,
            "allowed_mentions": { "parse": [] },
        });
        for _ in 0..4 {
            let response = self
                .http
                .post(&self.url)
                .json(&body)
                .send()
                .await
                .map_err(reqwest::Error::without_url)?;
            let status = response.status();
            if status.is_success() {
                return Ok(());
            }
            if status != StatusCode::TOO_MANY_REQUESTS {
                bail!("Discord refused the alert with {status}");
            }
            let wait = response
                .json::<Value>()
                .await
                .ok()
                .and_then(|body| body.get("retry_after").and_then(Value::as_f64))
                .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
                .unwrap_or(Duration::from_secs(5))
                .min(MAX_RETRY_WAIT);
            time::sleep(wait).await;
        }
        bail!("Discord kept answering 429")
    }
}
