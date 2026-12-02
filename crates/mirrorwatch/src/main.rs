//! `mirrorwatch`: Keeps local copies of watched GitHub repositories and Hugging Face models, and alerts on Discord when one is taken down.

use std::ffi::OsString;
use std::path::PathBuf;
use std::pin::pin;
use std::process::ExitCode;
use std::{env, io};

use futures::future;
use mirrorwatch_core::secrets::Secrets;
use mirrorwatch_core::service;
use tokio::runtime::Builder;
use tokio::signal::unix::{self, SignalKind};
use tracing_subscriber::EnvFilter;

/// Where the configuration is read from unless `MIRRORWATCH_CONFIG` says otherwise.
const DEFAULT_CONFIG: &str = "/config/mirrorwatch.toml";

fn main() -> anyhow::Result<ExitCode> {
    use std::io::Write as _;

    let arguments: Vec<OsString> = env::args_os().skip(1).collect();
    match arguments.as_slice() {
        [] => run(),
        [command] if command == "run" => run(),
        [command] if command == "health" => health(),
        [flag] if flag == "--version" => {
            let line = mirrorwatch_core::version_line();
            writeln!(io::stdout().lock(), "{line}")?;
            Ok(ExitCode::SUCCESS)
        }
        _ => {
            let name = env!("CARGO_BIN_NAME");
            writeln!(
                io::stderr().lock(),
                "usage: {name} [run | health | --version]"
            )?;
            Ok(ExitCode::from(2))
        }
    }
}

/// The configuration file: `MIRRORWATCH_CONFIG`, or `/config/mirrorwatch.toml`.
fn config_path() -> PathBuf {
    env::var_os("MIRRORWATCH_CONFIG").map_or_else(|| PathBuf::from(DEFAULT_CONFIG), PathBuf::from)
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
        service::run(&config_path(), Secrets::from_env(), shutdown).await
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
