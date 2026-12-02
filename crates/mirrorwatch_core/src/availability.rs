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

/// The alert a change from `before` to `now` calls for, if any. Only a change alerts, so an
/// item that stays down alerts once, and an item already down when first checked alerts too.
#[must_use]
pub fn change_alert(item: &str, before: Availability, now: &Observation) -> Option<String> {
    use Availability::*;

    let detail = now.detail.as_deref();
    match (before, now.availability) {
        (TakenDown, TakenDown) | (Gone, Gone) | (_, Unknown) | (Unknown | Available, Available) => {
            None
        }
        (_, TakenDown) => Some(match detail {
            Some(detail) => format!("**{item}** was taken down. {detail}"),
            None => format!("**{item}** was taken down."),
        }),
        (_, Gone) => Some(format!(
            "**{item}** is gone: the site says it doesn't exist. It may have been deleted, made \
             private, or renamed."
        )),
        (TakenDown | Gone, Available) => Some(format!("**{item}** is available again.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(availability: Availability, detail: Option<&str>) -> Observation {
        Observation {
            availability,
            detail: detail.map(str::to_owned),
        }
    }

    #[test]
    fn a_takedown_alerts_once_with_its_notice() {
        let notice = "Notice: https://github.com/github/dmca/blob/master/2026/12/example.md";
        let down = seen(Availability::TakenDown, Some(notice));
        let first = change_alert("github:a/b", Availability::Available, &down).unwrap();
        assert!(
            first.contains(notice),
            "the alert should link the notice: {first}"
        );
        assert_eq!(
            change_alert("github:a/b", Availability::TakenDown, &down),
            None,
            "staying down shouldn't alert again"
        );
    }

    #[test]
    fn an_item_down_at_its_first_check_alerts() {
        let down = seen(Availability::Gone, None);
        assert!(
            change_alert("github:a/b", Availability::Unknown, &down).is_some(),
            "a newly added item that's already gone should say so"
        );
    }

    #[test]
    fn coming_back_alerts_but_staying_up_does_not() {
        let up = seen(Availability::Available, None);
        assert!(
            change_alert("x", Availability::Gone, &up).is_some(),
            "back after a 404"
        );
        assert!(
            change_alert("x", Availability::TakenDown, &up).is_some(),
            "back after a 451"
        );
        assert_eq!(
            change_alert("x", Availability::Available, &up),
            None,
            "still up"
        );
        assert_eq!(
            change_alert("x", Availability::Unknown, &up),
            None,
            "first check, up"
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
