//! The file the running service rewrites every half minute, so `mirrorwatch health` can tell
//! a live service from a stuck one without a network port. It lives outside the data directory
//! and is found without reading the configuration, so a broken `mirrorwatch.toml`, which the
//! service rides out on its last good settings, can't make the healthcheck kill it.

use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{env, fs};

use anyhow::Result;

use crate::timestamp::Timestamp;

/// A file holding the Unix time of the last beat: `MIRRORWATCH_HEARTBEAT`, or
/// `mirrorwatch.heartbeat` in the temporary directory, which a container's `exec` shares.
#[derive(Debug, Clone)]
pub struct Heartbeat {
    path: PathBuf,
}

impl Heartbeat {
    /// The heartbeat in `path`.
    #[must_use]
    pub fn new(path: &Path) -> Self {
        Self {
            path: path.to_owned(),
        }
    }

    /// The heartbeat `MIRRORWATCH_HEARTBEAT` names, or the default one.
    #[must_use]
    pub fn from_env() -> Self {
        let path = env::var_os("MIRRORWATCH_HEARTBEAT").map_or_else(
            || env::temp_dir().join("mirrorwatch.heartbeat"),
            PathBuf::from,
        );
        Self { path }
    }

    /// Records a beat at `now`. The file is replaced whole, so a reader never sees half of it.
    ///
    /// # Errors
    ///
    /// Fails when the file can't be written.
    pub fn beat(&self, now: Timestamp) -> Result<()> {
        let mut partial = self.path.clone().into_os_string();
        partial.push(".tmp");
        fs::write(&partial, now.unix().to_string())?;
        fs::rename(&partial, &self.path)?;
        Ok(())
    }

    /// How long ago the last beat was, or `None` when there was none or the file is unreadable.
    #[must_use]
    pub fn age(&self, now: Timestamp) -> Option<Duration> {
        let text = fs::read_to_string(&self.path).ok()?;
        let beat: i64 = text.trim().parse().ok()?;
        u64::try_from(now.unix().saturating_sub(beat))
            .ok()
            .map(Duration::from_secs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn age_counts_from_the_last_beat() {
        let dir = tempfile::tempdir().unwrap();
        let heartbeat = Heartbeat::new(&dir.path().join("heartbeat"));
        let start = Timestamp::from_unix(1_000).unwrap();
        assert_eq!(heartbeat.age(start), None, "no beat yet");
        heartbeat.beat(start).unwrap();
        let later = Timestamp::from_unix(1_045).unwrap();
        assert_eq!(
            heartbeat.age(later),
            Some(Duration::from_secs(45)),
            "45 s since the beat"
        );
    }
}
