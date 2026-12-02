//! The long-running service: a pass over the watchlist every interval, a heartbeat, and the
//! health check the container runs.

use std::fs;
use std::future::Future;
use std::path::Path;
use std::pin::pin;
use std::time::{Duration, Instant};

use anyhow::Result;
use futures::future::{self, Either};
use tokio::time;

use crate::archiver::Archiver;
use crate::config::Config;
use crate::database::Database;
use crate::heartbeat::Heartbeat;
use crate::secrets::Secrets;
use crate::timestamp::Timestamp;

/// How often the heartbeat is written.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

/// The oldest heartbeat a healthy service has.
const HEALTHY_WITHIN: Duration = Duration::from_secs(120);

/// The flag that holds the configuration error that last alerted.
const CONFIG_ERROR_FLAG: &str = "config_error";

/// Runs passes over the watchlist in `config_path` until `shutdown` completes. The file is read
/// again before each pass, so an edit takes effect at the next one; an edit that breaks it
/// alerts once, and passes go on with the last good settings.
///
/// # Errors
///
/// Fails when the configuration is invalid at start, or the data directory or the database
/// can't be opened.
pub async fn run(
    config_path: &Path,
    secrets: Secrets,
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    let config = Config::load(config_path)?;
    fs::create_dir_all(&config.data_dir)?;
    let database = Database::open(&config.data_dir.join("mirrorwatch.db")).await?;
    let heartbeat = Heartbeat::from_env();
    tracing::info!(
        items = config.entries().len(),
        interval_minutes = config.interval_minutes,
        github_token = secrets.github_token.is_some(),
        huggingface_token = secrets.huggingface_token.is_some(),
        discord = secrets.discord_webhook_url.is_some(),
        "starting"
    );
    let work = pin!(passes(config_path, config, &secrets, &database));
    let beats = pin!(beat_forever(&heartbeat));
    let shutdown = pin!(shutdown);
    match future::select(future::select(work, beats), shutdown).await {
        Either::Left((Either::Left((result, _)) | Either::Right((result, _)), _)) => result,
        Either::Right(((), _)) => {
            tracing::info!("stopping");
            Ok(())
        }
    }
}

async fn passes(
    config_path: &Path,
    mut config: Config,
    secrets: &Secrets,
    database: &Database,
) -> Result<()> {
    loop {
        config = reload(config_path, config, database).await?;
        let started = Instant::now();
        let archiver = Archiver::try_new(config.clone(), secrets, database.clone())?;
        match archiver.run_pass().await {
            Ok(summary) => tracing::info!(
                items = summary.items,
                failures = summary.failures,
                seconds = started.elapsed().as_secs(),
                "finished a pass"
            ),
            Err(error) => tracing::error!(error = format!("{error:#}"), "the pass failed"),
        }
        time::sleep(config.interval().saturating_sub(started.elapsed())).await;
    }
}

/// The configuration to use for the next pass: the file's, or `current` when the file is
/// broken or moves the data directory, which needs a restart.
async fn reload(path: &Path, current: Config, database: &Database) -> Result<Config> {
    let problem = match Config::load(path) {
        Ok(fresh) if fresh.data_dir == current.data_dir => {
            database.set_flag(CONFIG_ERROR_FLAG, None).await?;
            return Ok(fresh);
        }
        Ok(_) => "`data_dir` changed; restart mirrorwatch to use the new one".to_owned(),
        Err(error) => format!("{error:#}"),
    };
    tracing::error!(error = %problem, "keeping the last good configuration");
    if database.flag(CONFIG_ERROR_FLAG).await?.as_deref() != Some(problem.as_str()) {
        let message = format!(
            "The configuration can't be used, so mirrorwatch keeps the last good one: {problem}"
        );
        database
            .alert_and_set_flag(
                &message,
                CONFIG_ERROR_FLAG,
                Some(&problem),
                Timestamp::now(),
            )
            .await?;
    }
    Ok(current)
}

async fn beat_forever(heartbeat: &Heartbeat) -> Result<()> {
    loop {
        if let Err(error) = heartbeat.beat(Timestamp::now()) {
            tracing::warn!(error = format!("{error:#}"), "couldn't write the heartbeat");
        }
        time::sleep(HEARTBEAT_INTERVAL).await;
    }
}

/// Whether the service wrote its heartbeat recently. It reads no configuration, so a broken
/// `mirrorwatch.toml` doesn't fail it.
#[must_use]
pub fn healthy() -> bool {
    let age = Heartbeat::from_env().age(Timestamp::now());
    age.is_some_and(|age| age <= HEALTHY_WITHIN)
}
