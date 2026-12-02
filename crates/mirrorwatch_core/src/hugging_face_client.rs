//! The Hugging Face Hub calls mirrorwatch makes: a model's status and files, and downloads.

use anyhow::{Result, bail};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC};
use reqwest::header::{AUTHORIZATION, HeaderMap};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde::Deserialize;
use serde_json::Value;

use crate::repo_name::RepoName;

/// The bytes a path segment of a download URL escapes: everything but letters, digits and
/// `-._~`.
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// A client for the Hugging Face Hub.
#[derive(Debug, Clone)]
pub struct HuggingFaceClient {
    http: Client,
    endpoint: String,
    token: Option<String>,
}

/// What the Hub says about a model.
#[derive(Debug, Clone)]
pub enum ModelStatus {
    /// It's up.
    Available(ModelInfo),
    /// The Hub disabled it: its page says so and its files refuse downloads.
    Disabled,
    /// Not found, or private. The Hub answers 401 rather than 404 to a request without a token.
    NotFound,
}

/// A model's current revision and files.
#[derive(Debug, Clone, Deserialize)]
pub struct ModelInfo {
    /// The commit the files belong to.
    pub sha: String,
    /// The files.
    #[serde(default)]
    pub siblings: Vec<ModelFile>,
}

/// One file of a model.
#[derive(Debug, Clone, Deserialize)]
pub struct ModelFile {
    /// Its path in the repository.
    #[serde(rename = "rfilename")]
    pub path: String,
    /// Its size, which the Hub lists when asked for blobs.
    pub size: Option<u64>,
    /// Its git blob id, the SHA-1 the Hub names a small file by.
    #[serde(rename = "blobId")]
    pub blob_id: Option<String>,
    /// For a file in large-file storage, its SHA-256.
    pub lfs: Option<LfsInfo>,
}

/// A large file's digest and size.
#[derive(Debug, Clone, Deserialize)]
pub struct LfsInfo {
    /// Its SHA-256, as hex.
    pub sha256: String,
    /// Its size.
    pub size: u64,
}

#[derive(Debug, Deserialize)]
struct StatusBody {
    #[serde(default)]
    disabled: bool,
}

impl HuggingFaceClient {
    /// A client for the Hub at `endpoint`, such as `https://huggingface.co`.
    #[must_use]
    pub fn new(http: Client, endpoint: &str, token: Option<String>) -> Self {
        Self {
            http,
            endpoint: endpoint.to_owned(),
            token,
        }
    }

    fn get(&self, url: &str) -> RequestBuilder {
        let request = self.http.get(url);
        match &self.token {
            Some(token) => request.header(AUTHORIZATION, format!("Bearer {token}")),
            None => request,
        }
    }

    /// Whether `model` is up, disabled or gone, and its files when up.
    ///
    /// The Hub answers 401 both to a model it doesn't have and to a token it rejects, so a 401
    /// to a request with a token is asked again without one, and that answer decides: a model
    /// that answers means the token is bad, which is an error rather than every model being
    /// gone, and any other answer reads as it would have without a token.
    ///
    /// # Errors
    ///
    /// Fails on a network error, a rejected `HF_TOKEN`, or an answer other than 200, 401, 404,
    /// 451, or a 403 that says the model is disabled.
    pub async fn model_status(&self, model: &RepoName) -> Result<ModelStatus> {
        let url = format!(
            "{}/api/models/{}/{}?blobs=true",
            self.endpoint,
            model.owner(),
            model.name()
        );
        let mut response = self.get(&url).send().await?;
        if response.status() == StatusCode::UNAUTHORIZED && self.token.is_some() {
            response = self.http.get(&url).send().await?;
            if response.status() == StatusCode::OK {
                bail!("the Hub rejected HF_TOKEN; replace it in the environment file");
            }
        }
        match response.status() {
            StatusCode::OK => {
                let body: Value = response.json().await?;
                let status: StatusBody = serde_json::from_value(body.clone())?;
                if status.disabled {
                    return Ok(ModelStatus::Disabled);
                }
                Ok(ModelStatus::Available(serde_json::from_value(body)?))
            }
            StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND => Ok(ModelStatus::NotFound),
            StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => Ok(ModelStatus::Disabled),
            StatusCode::FORBIDDEN if says_disabled(response.headers()) => Ok(ModelStatus::Disabled),
            status => bail!("the Hub answered {status} for {model}"),
        }
    }

    /// Whether `model` exists on the Hub, up or disabled, from one request without its file
    /// list. A 401 to a request with a token is asked again without one, as
    /// [`Self::model_status`] does; a model that answers then exists, whatever the token.
    ///
    /// # Errors
    ///
    /// Fails on a network error or an answer other than 200, 401, 404, 451, or a 403 that says
    /// the model is disabled.
    pub async fn model_exists(&self, model: &RepoName) -> Result<bool> {
        let url = format!(
            "{}/api/models/{}/{}",
            self.endpoint,
            model.owner(),
            model.name()
        );
        let mut response = self.get(&url).send().await?;
        if response.status() == StatusCode::UNAUTHORIZED && self.token.is_some() {
            response = self.http.get(&url).send().await?;
        }
        match response.status() {
            StatusCode::OK | StatusCode::UNAVAILABLE_FOR_LEGAL_REASONS => Ok(true),
            StatusCode::FORBIDDEN if says_disabled(response.headers()) => Ok(true),
            StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND => Ok(false),
            status => bail!("the Hub answered {status} for {model}"),
        }
    }

    /// The download URL of `path` at `revision`, each path segment escaped.
    fn file_url(&self, model: &RepoName, revision: &str, path: &str) -> String {
        let mut url = format!(
            "{}/{}/{}/resolve/{revision}",
            self.endpoint,
            model.owner(),
            model.name()
        );
        for segment in path.split('/') {
            url.push('/');
            url.extend(percent_encoding::utf8_percent_encode(segment, SEGMENT));
        }
        url
    }

    /// Starts downloading `path` at `revision`.
    ///
    /// # Errors
    ///
    /// Fails on a network error or an answer other than success. A gated model whose terms
    /// the token's account hasn't accepted answers 401 or 403.
    pub async fn download(&self, model: &RepoName, revision: &str, path: &str) -> Result<Response> {
        let url = self.file_url(model, revision, path);
        let response = self.get(&url).send().await?;
        match response.status() {
            status if status.is_success() => Ok(response),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => bail!(
                "the Hub refused {path} of {model} ({}): a gated model needs HF_TOKEN from an \
                 account that accepted its terms",
                response.status()
            ),
            status => bail!("the Hub answered {status} for {path} of {model}"),
        }
    }
}

/// Whether the Hub's `X-Error-Message` says the repository is disabled, as it does on a 403 for
/// a disabled model.
fn says_disabled(headers: &HeaderMap) -> bool {
    headers
        .get("x-error-message")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|message| message.to_ascii_lowercase().contains("disabled"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_urls_escape_each_segment_but_keep_the_slashes() {
        let client = HuggingFaceClient::new(Client::new(), "https://hub.example", None);
        let model = RepoName::try_new("some-lab/model").unwrap();
        assert_eq!(
            client.file_url(&model, "abc123", "sub dir/weights#1.safetensors"),
            "https://hub.example/some-lab/model/resolve/abc123/sub%20dir/weights%231.safetensors",
            "spaces and # are escaped, `/`, `.`, `-` and `_` are not"
        );
    }

    #[test]
    fn model_files_read_the_hub_names() {
        let file: ModelFile = serde_json::from_str(
            r#"{"rfilename": "model.safetensors", "blobId": "cdeb", "size": 453864,
                "lfs": {"sha256": "8111", "size": 453864, "pointerSize": 131}}"#,
        )
        .unwrap();
        assert_eq!(file.path, "model.safetensors", "rfilename is the path");
        assert_eq!(
            file.lfs.map(|lfs| lfs.sha256).as_deref(),
            Some("8111"),
            "the LFS digest"
        );
    }
}
