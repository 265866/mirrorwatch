//! The long-running service: a pass over the watchlist every interval or when the dashboard
//! asks, the dashboard, a heartbeat, and the health check the container runs.

use std::fs;
use std::future::Future;
use std::path::Path;
use std::pin::pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use futures::future::{self, Either};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio::time;

use crate::alert_card::AlertCard;
use crate::archiver::Archiver;
use crate::check_requests::CheckRequests;
use crate::cloud_store::CurrentCloud;
use crate::cloud_sync::CloudSync;
use crate::config::Config;
use crate::database::Database;
use crate::heartbeat::Heartbeat;
use crate::secrets::Secrets;
use crate::timestamp::Timestamp;
use crate::web_api::{self, NEXT_PASS_FLAG, WebOptions};
use crate::web_settings::WebSettings;

/// How often the heartbeat is written.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

/// The oldest heartbeat a healthy service has.
const HEALTHY_WITHIN: Duration = Duration::from_secs(120);

/// The flag that holds the configuration error that last alerted.
const CONFIG_ERROR_FLAG: &str = "config_error";

/// Runs passes over the watchlist in `config_path`, and the dashboard, until `shutdown`
/// completes. The file is read again before each pass, so an edit takes effect at the next one;
/// an edit that breaks it alerts once, and passes go on with the last good settings.
///
/// # Errors
///
/// Fails when the configuration is invalid at start, the data directory or the database can't
/// be opened, or the dashboard can't listen.
pub async fn run(
    config_path: &Path,
    secrets: Secrets,
    web: WebSettings,
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    let config = Config::load(config_path)?;
    fs::create_dir_all(&config.data_dir)?;
    let database = Database::open(&config.data_dir.join("mirrorwatch.db")).await?;
    let heartbeat = Heartbeat::from_env();
    let wake = Arc::new(Notify::new());
    let checks = Arc::new(CheckRequests::new());
    let cloud = Arc::new(CurrentCloud::default());
    let storage_wake = Arc::new(Notify::new());
    let router = web_api::router(
        &database,
        WebOptions {
            config_path: config_path.to_owned(),
            config: config.clone(),
            web_dir: web.web_dir,
            allowed_hosts: web.allowed_hosts,
            wake: wake.clone(),
            checks: checks.clone(),
            secrets: secrets.clone(),
            cloud: cloud.clone(),
            storage_wake: storage_wake.clone(),
        },
    )?;
    let listener = TcpListener::bind(web.listen).await?;
    tracing::info!(
        items = config.entries().len(),
        interval_minutes = config.interval_minutes,
        github_token = secrets.github_token.is_some(),
        huggingface_token = secrets.huggingface_token.is_some(),
        discord = secrets.discord_webhook_url.is_some(),
        storage = config.storage.mode.as_str(),
        dashboard = %web.listen,
        "starting"
    );
    let mut sync = CloudSync::new(&secrets, &database, &cloud, config_path);
    let syncing = Box::pin(sync.run(config.clone(), &storage_wake));
    let passing = passes(config_path, config, &secrets, &database, &wake, &checks);
    let work = pin!(async {
        match future::select(pin!(passing), syncing).await {
            Either::Left((result, _)) | Either::Right((result, _)) => result,
        }
    });
    let beats = pin!(beat_forever(&heartbeat));
    let serve = pin!(async { Ok(axum::serve(listener, router).await?) });
    let shutdown = pin!(shutdown);
    let running = future::select(future::select(work, beats), serve);
    match future::select(running, shutdown).await {
        Either::Left((
            Either::Left((Either::Left((result, _)) | Either::Right((result, _)), _))
            | Either::Right((result, _)),
            _,
        )) => result,
        Either::Right(((), _)) => {
            tracing::info!("stopping");
            Ok(())
        }
    }
}

/// Runs a pass over the watchlist in `config_path` every interval, or at once when `wake` is
/// notified, and between passes checks the items `checks` asks for as soon as they're asked for.
/// Those checks don't move the next pass: its time is fixed when the last one ends.
///
/// # Errors
///
/// Fails when the database fails between passes or the archiver can't be built; a failed pass
/// or check is only logged.
pub async fn passes(
    config_path: &Path,
    mut config: Config,
    secrets: &Secrets,
    database: &Database,
    wake: &Notify,
    checks: &CheckRequests,
) -> Result<()> {
    loop {
        config = reload(config_path, config, database).await?;
        database.set_flag(NEXT_PASS_FLAG, None).await?;
        let started = Instant::now();
        let archiver = Archiver::try_new(config.clone(), secrets, database.clone())?;
        match archiver.run_pass(checks).await {
            Ok(summary) => tracing::info!(
                items = summary.items,
                failures = summary.failures,
                seconds = started.elapsed().as_secs(),
                "finished a pass"
            ),
            Err(error) => tracing::error!(error = format!("{error:#}"), "the pass failed"),
        }
        let wait = config.interval().saturating_sub(started.elapsed());
        let next = Timestamp::from_unix(
            Timestamp::now()
                .unix()
                .saturating_add(i64::try_from(wait.as_secs()).unwrap_or(0)),
        )?;
        database
            .set_flag(NEXT_PASS_FLAG, Some(&next.rfc3339()))
            .await?;
        let mut due = pin!(time::sleep(wait));
        let mut pass_now = pin!(wake.notified());
        pass_now.as_mut().enable();
        loop {
            let requested = checks.take_all().await;
            if !requested.is_empty() {
                config = reload(config_path, config, database).await?;
                let archiver = Archiver::try_new(config.clone(), secrets, database.clone())?;
                if let Err(error) = archiver.check_now(&requested, checks).await {
                    tracing::error!(error = format!("{error:#}"), "the requested check failed");
                }
                continue;
            }
            let added = pin!(checks.added());
            let due_or_now = future::select(due.as_mut(), pass_now.as_mut());
            if let Either::Right(_) = future::select(added, due_or_now).await {
                break;
            }
        }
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
        database
            .alert_and_set_flag(
                &AlertCard::config_error(&problem),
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
