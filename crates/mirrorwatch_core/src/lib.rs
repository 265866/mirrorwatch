//! The logic behind `mirrorwatch`, apart from its binary so the binary's command-line and
//! runtime dependencies stay out of it.
//!
//! A pass over the watchlist checks each item with its site, keeps what changed (git refs under
//! `refs/snapshots/`, release and model files in a content-addressed store), records it all in
//! SQLite, and queues an alert when an item is taken down, disappears, comes back, or keeps
//! failing.

pub mod alert_card;
pub mod archiver;
pub mod availability;
pub mod blob_store;
pub mod check_requests;
pub mod cloud_store;
pub mod cloud_sync;
pub mod config;
pub mod config_file;
pub mod dashboard_query;
pub mod database;
pub mod discord_webhook;
pub mod disk_space;
pub mod download;
pub mod git_mirror;
pub mod git_reader;
pub mod github_client;
pub mod heartbeat;
pub mod hugging_face_client;
pub mod name_lookup;
pub mod repo_name;
pub mod secrets;
pub mod service;
pub mod sha256_digest;
pub mod tar_archive;
pub mod timestamp;
mod version_line;
pub mod watched_item;
pub mod web_api;
pub mod web_settings;

pub use version_line::version_line;
