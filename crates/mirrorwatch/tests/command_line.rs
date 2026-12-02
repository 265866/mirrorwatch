//! Tests for the command line of `mirrorwatch`.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

use tempfile::TempDir;

/// Runs the built `mirrorwatch` with `arguments`, reading the configuration at `config`.
fn run_with(arguments: &[&str], config: &Path) -> Output {
    let binary = env!("CARGO_BIN_EXE_mirrorwatch");
    Command::new(binary)
        .args(arguments)
        .env("MIRRORWATCH_CONFIG", config)
        .output()
        .expect("the binary should start")
}

/// Runs the built `mirrorwatch` with `arguments`.
fn run(arguments: &[&str]) -> Output {
    run_with(arguments, Path::new("/nonexistent/mirrorwatch.toml"))
}

/// A configuration whose data directory is under `dir`.
fn config_in(dir: &TempDir) -> PathBuf {
    let data = dir.path().join("data");
    fs::create_dir_all(&data).expect("the data directory");
    let config = dir.path().join("mirrorwatch.toml");
    fs::write(&config, format!("data_dir = \"{}\"\n", data.display())).expect("the config");
    config
}

#[test]
fn version_prints_the_version_line_and_succeeds() {
    let output = run(&["--version"]);
    assert!(
        output.status.success(),
        "CI's Container image job runs the image with `--version` and needs exit 0: {output:?}"
    );
    let name = "mirrorwatch";
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        format!("{name} {}\n", env!("CARGO_PKG_VERSION")),
        "`--version` should print the name and the version"
    );
}

#[test]
fn an_unknown_argument_fails() {
    let output = run(&["--unknown"]);
    assert_eq!(
        output.status.code(),
        Some(2),
        "an argument the service doesn't know should fail: {output:?}"
    );
}

/// Runs `mirrorwatch health` with its heartbeat at `heartbeat` and its configuration at
/// `config`.
fn health(heartbeat: &Path, config: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_mirrorwatch"))
        .arg("health")
        .env("MIRRORWATCH_HEARTBEAT", heartbeat)
        .env("MIRRORWATCH_CONFIG", config)
        .output()
        .expect("the binary should start")
}

#[test]
fn health_fails_without_a_heartbeat_and_passes_with_a_recent_one() {
    let dir = TempDir::new().expect("a scratch directory");
    let config = config_in(&dir);
    let heartbeat = dir.path().join("heartbeat");
    let output = health(&heartbeat, &config);
    assert_eq!(
        output.status.code(),
        Some(1),
        "no heartbeat is unhealthy: {output:?}"
    );

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("after 1970")
        .as_secs();
    fs::write(&heartbeat, now.to_string()).expect("the heartbeat");
    let output = health(&heartbeat, &config);
    assert!(
        output.status.success(),
        "a fresh heartbeat is healthy: {output:?}"
    );

    fs::write(&heartbeat, (now - 600).to_string()).expect("the heartbeat");
    let output = health(&heartbeat, &config);
    assert_eq!(
        output.status.code(),
        Some(1),
        "a ten-minute-old heartbeat is stale: {output:?}"
    );
}

#[test]
fn health_ignores_a_broken_configuration() {
    let dir = TempDir::new().expect("a scratch directory");
    let config = dir.path().join("mirrorwatch.toml");
    fs::write(&config, "intervl_minutes = 5\n").expect("the config");
    let heartbeat = dir.path().join("heartbeat");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("after 1970")
        .as_secs();
    fs::write(&heartbeat, now.to_string()).expect("the heartbeat");
    let output = health(&heartbeat, &config);
    assert!(
        output.status.success(),
        "a typo the running service rides out mustn't make the healthcheck restart it: {output:?}"
    );
}

#[test]
fn run_refuses_a_broken_configuration() {
    let dir = TempDir::new().expect("a scratch directory");
    let config = dir.path().join("mirrorwatch.toml");
    fs::write(&config, "[[github]]\nrepo = \"missing-owner\"\n").expect("the config");
    let output = run_with(&["run"], &config);
    assert!(
        !output.status.success(),
        "a broken configuration should stop the start: {output:?}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("missing-owner"),
        "the error names the bad entry: {stderr}"
    );
}
