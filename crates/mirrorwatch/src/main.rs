//! `mirrorwatch`: Keeps local copies of watched GitHub repositories and Hugging Face models, and alerts on Discord when one is taken down.

use std::ffi::OsString;
use std::path::PathBuf;
use std::pin::pin;
use std::process::ExitCode;
use std::{env, io};

use futures::future;
use mirrorwatch_core::cloud_store::ArchiveKey;
use mirrorwatch_core::secrets::Secrets;
use mirrorwatch_core::timestamp::Timestamp;
use mirrorwatch_core::web_settings::WebSettings;
use mirrorwatch_core::{cloud_store, discord_webhook, service};
use tokio::runtime::Builder;
use tokio::signal::unix::{self, SignalKind};
use tracing_subscriber::EnvFilter;

/// Where the configuration is read from unless `MIRRORWATCH_CONFIG` says otherwise.
const DEFAULT_CONFIG: &str = "/config/mirrorwatch.toml";

/// Where the dashboard listens unless `MIRRORWATCH_LISTEN` says otherwise.
const DEFAULT_LISTEN: &str = "127.0.0.1:8080";

fn main() -> anyhow::Result<ExitCode> {
    use std::io::Write as _;

    let arguments: Vec<OsString> = env::args_os().skip(1).collect();
    match arguments.as_slice() {
        [] => run(),
        [command] if command == "run" => run(),
        [command] if command == "health" => health(),
        [command] if command == "test-alert" => test_alert(),
        [command] if command == "archive-key" => archive_key(),
        [flag] if flag == "--version" => {
            let line = mirrorwatch_core::version_line();
            writeln!(io::stdout().lock(), "{line}")?;
            Ok(ExitCode::SUCCESS)
        }
        _ => {
            let name = env!("CARGO_BIN_NAME");
            writeln!(
                io::stderr().lock(),
                "usage: {name} [run | health | test-alert | archive-key | --version]"
            )?;
            Ok(ExitCode::from(2))
        }
    }
}

/// The configuration file: `MIRRORWATCH_CONFIG`, or `/config/mirrorwatch.toml`.
fn config_path() -> PathBuf {
    env::var_os("MIRRORWATCH_CONFIG").map_or_else(|| PathBuf::from(DEFAULT_CONFIG), PathBuf::from)
}

/// The dashboard's settings from `MIRRORWATCH_LISTEN` (default `127.0.0.1:8080`),
/// `MIRRORWATCH_WEB_DIR` (the built web UI) and `MIRRORWATCH_ALLOWED_HOSTS` (comma-separated
/// host names to answer besides addresses and Tailscale names).
fn web_settings() -> anyhow::Result<WebSettings> {
    use anyhow::Context as _;

    let listen = env::var("MIRRORWATCH_LISTEN").unwrap_or_else(|_| DEFAULT_LISTEN.to_owned());
    let allowed = env::var("MIRRORWATCH_ALLOWED_HOSTS").unwrap_or_default();
    Ok(WebSettings {
        listen: listen
            .parse()
            .with_context(|| format!("MIRRORWATCH_LISTEN {listen:?} isn't an address and port"))?,
        web_dir: env::var_os("MIRRORWATCH_WEB_DIR").map(PathBuf::from),
        allowed_hosts: allowed
            .split(',')
            .map(str::trim)
            .filter(|host| !host.is_empty())
            .map(str::to_owned)
            .collect(),
    })
}

/// Runs the service until SIGTERM or SIGINT.
fn run() -> anyhow::Result<ExitCode> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_target(false)
        .with_ansi(false)
        .init();
    let runtime = Builder::new_multi_thread().enable_all().build()?;
    runtime.block_on(async {
        let mut terminate = unix::signal(SignalKind::terminate())?;
        let mut interrupt = unix::signal(SignalKind::interrupt())?;
        let shutdown = async {
            future::select(pin!(terminate.recv()), pin!(interrupt.recv())).await;
        };
        service::run(
            &config_path(),
            Secrets::from_env(),
            web_settings()?,
            shutdown,
        )
        .await
    })?;
    Ok(ExitCode::SUCCESS)
}

/// Exits 0 when the running service wrote its heartbeat recently, for the container's
/// healthcheck.
fn health() -> anyhow::Result<ExitCode> {
    use std::io::Write as _;

    if service::healthy() {
        Ok(ExitCode::SUCCESS)
    } else {
        writeln!(io::stderr().lock(), "unhealthy: no recent heartbeat")?;
        Ok(ExitCode::FAILURE)
    }
}

/// Prints a new archive key as the `MIRRORWATCH_ARCHIVE_KEY=` line for `mirrorwatch.env`,
/// after a comment with its id, which the dashboard shows for the key in use.
fn archive_key() -> anyhow::Result<ExitCode> {
    use std::io::Write as _;

    let ArchiveKey { secret, id } = cloud_store::new_archive_key();
    let mut out = io::stdout().lock();
    writeln!(
        out,
        "# Archive key {id}. Keep a copy apart from this machine: without it, nothing mirrorwatch \
         uploads can be read."
    )?;
    writeln!(out, "MIRRORWATCH_ARCHIVE_KEY={secret}")?;
    Ok(ExitCode::SUCCESS)
}

/// Sends one sample card straight to `DISCORD_WEBHOOK_URL`, not through the queue, and prints
/// `sent`, or the error, which never holds the URL. Fails when no webhook is set or Discord
/// doesn't take the card.
fn test_alert() -> anyhow::Result<ExitCode> {
    use std::io::Write as _;

    let Some(url) = Secrets::from_env().discord_webhook_url else {
        writeln!(io::stderr().lock(), "DISCORD_WEBHOOK_URL isn't set")?;
        return Ok(ExitCode::FAILURE);
    };
    let runtime = Builder::new_current_thread().enable_all().build()?;
    match runtime.block_on(discord_webhook::send_sample(url, Timestamp::now())) {
        Ok(()) => {
            writeln!(io::stdout().lock(), "sent")?;
            Ok(ExitCode::SUCCESS)
        }
        Err(error) => {
            writeln!(
                io::stderr().lock(),
                "couldn't send the test alert: {error:#}"
            )?;
            Ok(ExitCode::FAILURE)
        }
    }
}
