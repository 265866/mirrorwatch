//! The `owner/name` that GitHub and Hugging Face both name a repository by.

use std::fmt::{self, Display, Formatter};

use anyhow::{Result, bail};

/// A repository's `owner/name`, checked against the characters both sites allow, so it is safe
/// to use as a path under the data directory and in a URL.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Deserialize)]
#[serde(try_from = "String")]
pub struct RepoName {
    owner: String,
    name: String,
}

impl RepoName {
    /// Reads `owner/name`.
    ///
    /// # Errors
    ///
    /// Fails unless the text is two parts split by one `/`, each 1 to 100 ASCII letters, digits,
    /// `-`, `_` or `.`, neither `.` nor `..`, and the owner without a `.`.
    pub fn try_new(text: &str) -> Result<Self> {
        let Some((owner, name)) = text.split_once('/') else {
            bail!("{text:?} isn't `owner/name`");
        };
        for part in [owner, name] {
            let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
            if part.is_empty() || part.len() > 100 || !part.chars().all(allowed) {
                bail!(
                    "{text:?} isn't `owner/name`, each part 1 to 100 letters, digits, `-`, `_` or `.`"
                );
            }
            if part == "." || part == ".." {
                bail!("{text:?} names `.` or `..`");
            }
        }
        if owner.contains('.') {
            bail!("{text:?} has a `.` in its owner, which neither site allows");
        }
        Ok(Self {
            owner: owner.to_owned(),
            name: name.to_owned(),
        })
    }

    /// The account or organization.
    #[must_use]
    pub fn owner(&self) -> &str {
        &self.owner
    }

    /// The repository's own name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl TryFrom<String> for RepoName {
    type Error = anyhow::Error;

    fn try_from(text: String) -> Result<Self> {
        Self::try_new(&text)
    }
}

impl Display for RepoName {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.owner, self.name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_and_name_parse() {
        let repo = RepoName::try_new("some-org/model_v2.1").unwrap();
        assert_eq!(
            (repo.owner(), repo.name()),
            ("some-org", "model_v2.1"),
            "both parts"
        );
        assert_eq!(
            repo.to_string(),
            "some-org/model_v2.1",
            "it prints as written"
        );
    }

    #[test]
    fn unsafe_or_malformed_names_fail() {
        for text in [
            "no-slash",
            "a/b/c",
            "/name",
            "owner/",
            "owner/..",
            "o.wner/name",
            "a/b c",
        ] {
            assert!(RepoName::try_new(text).is_err(), "{text:?} should fail");
        }
    }
}
