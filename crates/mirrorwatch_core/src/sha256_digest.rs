//! A SHA-256 digest, the name every stored file goes by.

use std::fmt::{self, Display, Formatter};

use anyhow::{Result, bail};

/// A SHA-256 digest, shown as 64 lowercase hex digits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Sha256Digest([u8; 32]);

impl Sha256Digest {
    /// Wraps the raw bytes of a digest.
    #[must_use]
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Reads 64 hex digits, in either case.
    ///
    /// # Errors
    ///
    /// Fails when `hex` isn't exactly 64 hex digits.
    pub fn from_hex(hex: &str) -> Result<Self> {
        let digits = hex.as_bytes();
        if digits.len() != 64 {
            bail!(
                "a SHA-256 digest has 64 hex digits, not {}: {hex:?}",
                digits.len()
            );
        }
        let mut bytes = [0_u8; 32];
        for (byte, pair) in bytes.iter_mut().zip(digits.as_chunks::<2>().0) {
            let (Some(high), Some(low)) = (hex_value(pair[0]), hex_value(pair[1])) else {
                bail!("a SHA-256 digest holds only hex digits: {hex:?}");
            };
            *byte = high << 4 | low;
        }
        Ok(Self(bytes))
    }

    /// Reads GitHub's `sha256:<hex>` form of a release asset's digest. Another algorithm gives
    /// `None`, since there is nothing to compare it with.
    ///
    /// # Errors
    ///
    /// Fails when the digest says SHA-256 but its hex doesn't parse.
    pub fn from_github(digest: &str) -> Result<Option<Self>> {
        match digest.strip_prefix("sha256:") {
            Some(hex) => Self::from_hex(hex).map(Some),
            None => Ok(None),
        }
    }
}

/// The value of one hex digit, or `None` for any other byte.
fn hex_value(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        b'A'..=b'F' => Some(digit - b'A' + 10),
        _ => None,
    }
}

impl Display for Sha256Digest {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    #[test]
    fn hex_round_trips_in_lowercase() {
        let digest = Sha256Digest::from_hex(&EMPTY.to_uppercase()).unwrap();
        assert_eq!(
            digest.to_string(),
            EMPTY,
            "the digest should print as lowercase hex"
        );
    }

    #[test]
    fn wrong_length_or_digits_fail() {
        assert!(
            Sha256Digest::from_hex(&EMPTY[1..]).is_err(),
            "63 digits should fail"
        );
        let not_hex = format!("{}g", &EMPTY[1..]);
        assert!(
            Sha256Digest::from_hex(&not_hex).is_err(),
            "a `g` isn't a hex digit"
        );
    }

    #[test]
    fn github_digests_name_their_algorithm() {
        let parsed = Sha256Digest::from_github(&format!("sha256:{EMPTY}")).unwrap();
        assert_eq!(
            parsed.map(|digest| digest.to_string()),
            Some(EMPTY.to_owned()),
            "sha256"
        );
        assert_eq!(
            Sha256Digest::from_github("sha512:abc").unwrap(),
            None,
            "another algorithm"
        );
        assert!(
            Sha256Digest::from_github("sha256:xyz").is_err(),
            "a broken SHA-256 digest"
        );
    }
}
