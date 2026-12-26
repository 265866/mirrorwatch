//! The two ways mirrorwatch writes a time: RFC 3339 in the database and in JSON, and a compact UTC
//! form in snapshot ref names.

use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// A moment, in UTC, as the database and the snapshot refs write it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Timestamp(OffsetDateTime);

impl Timestamp {
    /// Now.
    #[must_use]
    pub fn now() -> Self {
        Self(OffsetDateTime::now_utc())
    }

    /// The moment `seconds` after the Unix epoch, for tests and stored heartbeats.
    ///
    /// # Errors
    ///
    /// Fails when the number is outside the years `time` supports.
    pub fn from_unix(seconds: i64) -> anyhow::Result<Self> {
        Ok(Self(OffsetDateTime::from_unix_timestamp(seconds)?))
    }

    /// Seconds since the Unix epoch.
    #[must_use]
    pub fn unix(self) -> i64 {
        self.0.unix_timestamp()
    }

    /// RFC 3339, such as `2026-12-01T18:46:46Z`.
    #[must_use]
    pub fn rfc3339(self) -> String {
        self.0
            .replace_nanosecond(0)
            .unwrap_or(self.0)
            .format(&Rfc3339)
            .unwrap_or_else(|_| self.0.unix_timestamp().to_string())
    }

    /// How long after this moment the next second starts.
    #[must_use]
    pub fn until_next_second(self) -> Duration {
        Duration::from_nanos(u64::from(1_000_000_000 - self.0.nanosecond()))
    }

    /// Reads an RFC 3339 time the database stored.
    ///
    /// # Errors
    ///
    /// Fails when `text` isn't RFC 3339.
    pub fn parse_rfc3339(text: &str) -> anyhow::Result<Self> {
        Ok(Self(OffsetDateTime::parse(text, &Rfc3339)?))
    }

    /// The compact form a snapshot's ref namespace takes, such as `20261201T184646Z`. It sorts in
    /// time order and holds no character a ref name refuses.
    #[must_use]
    pub fn snapshot_name(self) -> String {
        let t = self.0;
        format!(
            "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
            t.year(),
            u8::from(t.month()),
            t.day(),
            t.hour(),
            t.minute(),
            t.second()
        )
    }
}

impl Serialize for Timestamp {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.rfc3339())
    }
}

impl<'de> Deserialize<'de> for Timestamp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::parse_rfc3339(&text).map_err(de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_holds_the_database_form() {
        let moment = Timestamp::from_unix(1_796_150_806).unwrap();
        let json = serde_json::to_string(&moment).unwrap();
        assert_eq!(json, "\"2026-12-01T18:46:46Z\"", "RFC 3339 in a string");
        let read: Timestamp = serde_json::from_str(&json).unwrap();
        assert_eq!(read, moment, "it reads back");
        assert!(
            serde_json::from_str::<Timestamp>("\"yesterday\"").is_err(),
            "a string that isn't RFC 3339 fails"
        );
    }

    #[test]
    fn the_next_second_is_at_most_a_second_away() {
        let whole = Timestamp::from_unix(1_796_150_806).unwrap();
        assert_eq!(
            whole.until_next_second(),
            Duration::from_secs(1),
            "a second that just started"
        );
        let late = Timestamp::parse_rfc3339("2026-12-01T18:46:46.75Z").unwrap();
        assert_eq!(
            late.until_next_second(),
            Duration::from_millis(250),
            "a quarter of the second is left"
        );
    }

    #[test]
    fn both_forms_write_utc() {
        let moment = Timestamp::from_unix(1_796_150_806).unwrap();
        assert_eq!(moment.rfc3339(), "2026-12-01T18:46:46Z", "RFC 3339");
        assert_eq!(
            moment.snapshot_name(),
            "20261201T184646Z",
            "the snapshot name"
        );
        assert_eq!(
            Timestamp::parse_rfc3339(&moment.rfc3339()).unwrap(),
            moment,
            "the database form reads back"
        );
    }
}
