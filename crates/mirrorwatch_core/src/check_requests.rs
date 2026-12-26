//! The items the dashboard asked to check now, outside the schedule.

use std::collections::BTreeSet;
use std::mem;

use tokio::sync::{Mutex, Notify};

/// Items waiting for a check someone asked for, by key. The pass loop checks them as soon as it
/// can: a running pass covers each one it hasn't reached yet, and the rest are checked right
/// after it, without a pass and without moving the next one.
#[derive(Debug, Default)]
pub struct CheckRequests {
    keys: Mutex<BTreeSet<String>>,
    added: Notify,
}

impl CheckRequests {
    /// No requests yet.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Asks for the item with `key` to be checked, and wakes the pass loop if it's waiting.
    pub async fn request(&self, key: &str) {
        self.keys.lock().await.insert(key.to_owned());
        self.added.notify_one();
    }

    /// Drops the request for `key`, since a pass is about to check it. Returns whether there was one.
    pub async fn remove(&self, key: &str) -> bool {
        self.keys.lock().await.remove(key)
    }

    /// Takes every request waiting.
    pub async fn take_all(&self) -> BTreeSet<String> {
        mem::take(&mut *self.keys.lock().await)
    }

    /// Completes when a request arrives, or at once when one arrived since this last completed,
    /// so a request made while the loop was busy isn't missed.
    pub async fn added(&self) {
        self.added.notified().await;
    }
}
