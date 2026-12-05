//! The tokens and the webhook address, read from the environment and never printed.

use std::env;
use std::fmt::{self, Debug, Formatter};

/// The credentials mirrorwatch reads from its environment. Each is optional: without a GitHub
/// token the API allows 60 requests an hour, without a Hugging Face token gated models can't be
/// downloaded, and without a webhook alerts only reach the log.
#[derive(Clone, Default)]
pub struct Secrets {
    /// `GITHUB_TOKEN`: a fine-grained personal access token with no permissions added.
    pub github_token: Option<String>,
    /// `HF_TOKEN`: a Hugging Face read token.
    pub huggingface_token: Option<String>,
    /// `DISCORD_WEBHOOK_URL`: where alerts go.
    pub discord_webhook_url: Option<String>,
    /// `S3_ACCESS_KEY_ID`: the bucket's access key, for `[storage]`.
    pub s3_access_key_id: Option<String>,
    /// `S3_SECRET_ACCESS_KEY`: the bucket's secret key.
    pub s3_secret_access_key: Option<String>,
    /// `MIRRORWATCH_ARCHIVE_KEY`: the age secret key files are encrypted to before they go to
    /// the bucket. Without it, nothing in the bucket can be read.
    pub archive_key: Option<String>,
}

impl Secrets {
    /// Reads `GITHUB_TOKEN`, `HF_TOKEN`, `DISCORD_WEBHOOK_URL`, `S3_ACCESS_KEY_ID`,
    /// `S3_SECRET_ACCESS_KEY` and `MIRRORWATCH_ARCHIVE_KEY`. An empty or unset variable is no
    /// credential.
    #[must_use]
    pub fn from_env() -> Self {
        let read = |name: &str| env::var(name).ok().filter(|value| !value.trim().is_empty());
        Self {
            github_token: read("GITHUB_TOKEN"),
            huggingface_token: read("HF_TOKEN"),
            discord_webhook_url: read("DISCORD_WEBHOOK_URL"),
            s3_access_key_id: read("S3_ACCESS_KEY_ID"),
            s3_secret_access_key: read("S3_SECRET_ACCESS_KEY"),
            archive_key: read("MIRRORWATCH_ARCHIVE_KEY"),
        }
    }
}

impl Debug for Secrets {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.debug_struct("Secrets")
            .field("github_token", &self.github_token.as_ref().map(|_| "<set>"))
            .field(
                "huggingface_token",
                &self.huggingface_token.as_ref().map(|_| "<set>"),
            )
            .field(
                "discord_webhook_url",
                &self.discord_webhook_url.as_ref().map(|_| "<set>"),
            )
            .field(
                "s3_access_key_id",
                &self.s3_access_key_id.as_ref().map(|_| "<set>"),
            )
            .field(
                "s3_secret_access_key",
                &self.s3_secret_access_key.as_ref().map(|_| "<set>"),
            )
            .field("archive_key", &self.archive_key.as_ref().map(|_| "<set>"))
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_output_hides_the_values() {
        let secrets = Secrets {
            github_token: Some("token-value".to_owned()),
            huggingface_token: None,
            discord_webhook_url: Some("https://example.invalid/hook".to_owned()),
            s3_secret_access_key: Some("s3-secret-value".to_owned()),
            archive_key: Some("AGE-SECRET-KEY-1VALUE".to_owned()),
            ..Secrets::default()
        };
        let shown = format!("{secrets:?}");
        assert!(
            !shown.contains("token-value"),
            "the token must not print: {shown}"
        );
        assert!(
            !shown.contains("example.invalid"),
            "the webhook must not print: {shown}"
        );
        for secret in ["s3-secret-value", "AGE-SECRET-KEY-1VALUE"] {
            assert!(!shown.contains(secret), "{secret} must not print: {shown}");
        }
        assert!(
            shown.contains("<set>"),
            "it should still say which are set: {shown}"
        );
    }
}
