//! The items the dashboard asked to check now, outside the schedule, and what came of it.

use std::collections::BTreeMap;
use std::mem;

use serde::Serialize;
use tokio::sync::{Mutex, Notify};

use crate::timestamp::Timestamp;

/// Outcomes kept for each item, so whoever asked can still read theirs after a few newer checks.
const OUTCOMES_KEPT: usize = 10;

/// How a check that someone asked for ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RequestedCheck {
    /// The newest request it answers. It answers the older ones too, down to the check before it.
    pub request: i64,
    /// What the site last said when the check ended.
    pub availability: &'static str,
    /// Failed checks in a row when it ended, itself included; 0 when it worked.
    pub consecutive_failures: u32,
    /// Whether it found the item up after it was down or failing.
    pub recovered: bool,
    /// Whether it kept a new version or file.
    pub copied: bool,
}

/// Items waiting for a check someone asked for, by key. The pass loop checks them as soon as it
/// can: a running pass covers each one it hasn't reached yet, and the rest are checked right
/// after it, without a pass and without moving the next one.
#[derive(Debug, Default)]
pub struct CheckRequests {
    state: Mutex<State>,
    added: Notify,
}

#[derive(Debug, Default)]
struct State {
    last: i64,
    /// The newest request for each item that waits.
    waiting: BTreeMap<String, i64>,
    /// The last few outcomes for each item, oldest first.
    outcomes: BTreeMap<String, Vec<RequestedCheck>>,
}

impl CheckRequests {
    /// No requests yet.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Asks for the item with `key` to be checked, and wakes the pass loop if it's waiting.
    /// Returns the request's number, by which [`Self::outcomes`] says how it ended. A later one is
    /// larger, also after a restart, so an outcome never passes for another request's.
    pub async fn request(&self, key: &str) -> i64 {
        let number = {
            let mut state = self.state.lock().await;
            state.last = (state.last + 1).max(Timestamp::now().unix().saturating_mul(1000));
            let number = state.last;
            state.waiting.insert(key.to_owned(), number);
            number
        };
        self.added.notify_one();
        number
    }

    /// Takes the request for `key`, since a pass is about to check it. Returns the newest one's
    /// number, or `None` when nobody asked.
    pub async fn take(&self, key: &str) -> Option<i64> {
        self.state.lock().await.waiting.remove(key)
    }

    /// Takes every request waiting: the newest one's number for each item.
    pub async fn take_all(&self) -> BTreeMap<String, i64> {
        mem::take(&mut self.state.lock().await.waiting)
    }

    /// Records how a check of the item with `key` ended, for whoever asked for it.
    pub async fn answer(&self, key: &str, outcome: RequestedCheck) {
        let mut state = self.state.lock().await;
        let outcomes = state.outcomes.entry(key.to_owned()).or_default();
        outcomes.push(outcome);
        if outcomes.len() > OUTCOMES_KEPT {
            outcomes.remove(0);
        }
    }

    /// How the last few checks someone asked for of the item with `key` ended, oldest first. The
    /// first one whose `request` isn't smaller than a request's number answers that request.
    pub async fn outcomes(&self, key: &str) -> Vec<RequestedCheck> {
        let state = self.state.lock().await;
        state.outcomes.get(key).cloned().unwrap_or_default()
    }

    /// Completes when a request arrives, or at once when one arrived since this last completed,
    /// so a request made while the loop was busy isn't missed.
    pub async fn added(&self) {
        self.added.notified().await;
    }
}
