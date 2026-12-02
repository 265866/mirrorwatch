//! Whether a name exists on GitHub and on the Hugging Face Hub, for the dashboard to pick the
//! kind of an item being added.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use futures::future;
use serde::Serialize;
use tokio::sync::Mutex;
use tokio::time;

use crate::github_client::{GitHubClient, RepoStatus};
use crate::hugging_face_client::HuggingFaceClient;
use crate::repo_name::RepoName;
use crate::watched_item::WatchedItem;

/// The longest a site is waited for before its answer is unknown.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);

/// How long a found or missing answer is reused, so typing a name doesn't spend the GitHub
/// requests the passes need.
const REMEMBER_FOR: Duration = Duration::from_mins(10);

/// The most answers remembered; past it, expired ones are dropped, then all.
const REMEMBERED: usize = 1000;

/// Whether a name exists on one site.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Presence {
    /// It's there, up or taken down.
    Found,
    /// The site says it isn't, or it's private.
    Missing,
    /// The site couldn't be asked: a timeout, a rate limit, or an error answer.
    Unknown,
}

/// Where a name exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Lookup {
    /// As a GitHub repository.
    pub github: Presence,
    /// As a Hugging Face model.
    pub huggingface: Presence,
}

/// Asks both sites about names, remembering each definite answer for a while.
#[derive(Debug)]
pub struct NameLookup {
    github: GitHubClient,
    huggingface: HuggingFaceClient,
    remembered: Mutex<HashMap<String, Remembered>>,
}

/// A definite answer and when it came.
#[derive(Debug, Clone, Copy)]
struct Remembered {
    presence: Presence,
    at: Instant,
}

impl NameLookup {
    /// Asks the sites these clients reach.
    #[must_use]
    pub fn new(github: GitHubClient, huggingface: HuggingFaceClient) -> Self {
        Self {
            github,
            huggingface,
            remembered: Mutex::default(),
        }
    }

    /// Where `name` exists. Both sites are asked at once, each for at most five seconds, unless
    /// a definite answer from the last ten minutes is remembered.
    pub async fn lookup(&self, name: &RepoName) -> Lookup {
        let github_key = WatchedItem::GitHub(name.clone()).key();
        let huggingface_key = WatchedItem::HuggingFace(name.clone()).key();
        let github = self.answer(&github_key, async {
            match self.github.repo_status(name).await? {
                RepoStatus::Available { .. } | RepoStatus::Blocked { .. } => Ok(Presence::Found),
                RepoStatus::NotFound => Ok(Presence::Missing),
            }
        });
        let huggingface = self.answer(&huggingface_key, async {
            Ok(if self.huggingface.model_exists(name).await? {
                Presence::Found
            } else {
                Presence::Missing
            })
        });
        let (github, huggingface) = future::join(github, huggingface).await;
        Lookup {
            github,
            huggingface,
        }
    }

    /// The remembered answer for `key`, or `ask`'s within the time limit, remembered when
    /// definite.
    async fn answer(
        &self,
        key: &str,
        ask: impl Future<Output = anyhow::Result<Presence>>,
    ) -> Presence {
        let now = Instant::now();
        if let Some(remembered) = self.remembered.lock().await.get(key)
            && now.duration_since(remembered.at) < REMEMBER_FOR
        {
            return remembered.presence;
        }
        let presence = match time::timeout(ANSWER_WITHIN, ask).await {
            Ok(Ok(presence)) => presence,
            Ok(Err(error)) => {
                tracing::info!(%key, error = format!("{error:#}"), "a name lookup failed");
                Presence::Unknown
            }
            Err(_) => {
                tracing::info!(%key, "a name lookup timed out");
                Presence::Unknown
            }
        };
        if presence != Presence::Unknown {
            let mut remembered = self.remembered.lock().await;
            if remembered.len() >= REMEMBERED {
                remembered.retain(|_, answer| now.duration_since(answer.at) < REMEMBER_FOR);
                if remembered.len() >= REMEMBERED {
                    remembered.clear();
                }
            }
            remembered.insert(key.to_owned(), Remembered { presence, at: now });
        }
        presence
    }
}
