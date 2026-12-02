//! One entry of the watchlist.

use std::fmt::{self, Display, Formatter};

use crate::repo_name::RepoName;

/// What a watchlist entry names, and where it lives.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WatchedItem {
    /// A GitHub repository: its code, with every version mirrorwatch saw, and its releases.
    GitHub(RepoName),
    /// A Hugging Face model: every revision mirrorwatch saw.
    HuggingFace(RepoName),
}

impl WatchedItem {
    /// The item's key in the database, such as `github:owner/name`. Display shows the same.
    #[must_use]
    pub fn key(&self) -> String {
        self.to_string()
    }

    /// The site, as the database's `kind` column holds it.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::GitHub(_) => "github",
            Self::HuggingFace(_) => "huggingface",
        }
    }

    /// The `owner/name` on its site.
    #[must_use]
    pub fn repo(&self) -> &RepoName {
        match self {
            Self::GitHub(repo) | Self::HuggingFace(repo) => repo,
        }
    }
}

impl Display for WatchedItem {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.kind(), self.repo())
    }
}
