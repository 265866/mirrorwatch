//! Whether a watched item is still up, and which changes are worth an alert.

use anyhow::{Result, bail};

/// What the site last said about an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Availability {
    /// Not checked yet.
    Unknown,
    /// Up and readable.
    Available,
    /// Blocked for legal reasons: GitHub's HTTP 451, or a model Hugging Face disabled.
    TakenDown,
    /// Not found: deleted, made private, or renamed without a redirect.
    Gone,
}

impl Availability {
    /// The value the database stores.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Available => "available",
            Self::TakenDown => "taken_down",
            Self::Gone => "gone",
        }
    }

    /// Reads a value the database stored.
    ///
    /// # Errors
    ///
    /// Fails on a value [`Availability::as_str`] never writes.
    pub fn parse(text: &str) -> Result<Self> {
        Ok(match text {
            "unknown" => Self::Unknown,
            "available" => Self::Available,
            "taken_down" => Self::TakenDown,
            "gone" => Self::Gone,
            other => bail!("unknown availability {other:?} in the database"),
        })
    }
}

/// What a check found: the availability, and for a takedown or a disappearance, what the site
/// said, such as the link to a DMCA notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    /// The new availability.
    pub availability: Availability,
    /// The site's reason or notice link, when it gave one.
    pub detail: Option<String>,
}

/// A change of availability that alerts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// The item was taken down.
    TakenDown,
    /// The item's site says it doesn't exist.
    Gone,
    /// The item is up after being taken down or gone.
    Back,
}

/// The change from `before` to `now` that calls for an alert, if any. Only a change alerts, so
/// an item that stays down alerts once, and an item already down when first checked alerts too.
#[must_use]
pub fn change(before: Availability, now: Availability) -> Option<Change> {
    use Availability::*;

    match (before, now) {
        (TakenDown, TakenDown) | (Gone, Gone) | (_, Unknown) | (Unknown | Available, Available) => {
            None
        }
        (_, TakenDown) => Some(Change::TakenDown),
        (_, Gone) => Some(Change::Gone),
        (TakenDown | Gone, Available) => Some(Change::Back),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_takedown_alerts_once() {
        assert_eq!(
            change(Availability::Available, Availability::TakenDown),
            Some(Change::TakenDown),
            "taken down"
        );
        assert_eq!(
            change(Availability::TakenDown, Availability::TakenDown),
            None,
            "staying down shouldn't alert again"
        );
        assert_eq!(
            change(Availability::TakenDown, Availability::Gone),
            Some(Change::Gone),
            "from taken down to gone"
        );
    }

    #[test]
    fn an_item_down_at_its_first_check_alerts() {
        assert_eq!(
            change(Availability::Unknown, Availability::Gone),
            Some(Change::Gone),
            "a newly added item that's already gone should say so"
        );
    }

    #[test]
    fn coming_back_alerts_but_staying_up_does_not() {
        assert_eq!(
            change(Availability::Gone, Availability::Available),
            Some(Change::Back),
            "back after a 404"
        );
        assert_eq!(
            change(Availability::TakenDown, Availability::Available),
            Some(Change::Back),
            "back after a 451"
        );
        assert_eq!(
            change(Availability::Available, Availability::Available),
            None,
            "still up"
        );
        assert_eq!(
            change(Availability::Unknown, Availability::Available),
            None,
            "first check, up"
        );
        assert_eq!(
            change(Availability::Gone, Availability::Unknown),
            None,
            "nothing learned"
        );
    }

    #[test]
    fn stored_values_round_trip() {
        for value in [
            Availability::Unknown,
            Availability::Available,
            Availability::TakenDown,
            Availability::Gone,
        ] {
            assert_eq!(
                Availability::parse(value.as_str()).unwrap(),
                value,
                "{value:?}"
            );
        }
        assert!(
            Availability::parse("down").is_err(),
            "an unknown value should fail"
        );
    }
}
