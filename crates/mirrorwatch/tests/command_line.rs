//! Tests for the command line of `mirrorwatch`.

use std::io::BufReader;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{fs, thread};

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

/// Runs `mirrorwatch test-alert` with `DISCORD_WEBHOOK_URL` set to `webhook`, or unset.
fn test_alert(webhook: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_mirrorwatch"));
    command.arg("test-alert").env_remove("DISCORD_WEBHOOK_URL");
    if let Some(webhook) = webhook {
        command.env("DISCORD_WEBHOOK_URL", webhook);
    }
    command.output().expect("the binary should start")
}

/// What a one-request stand-in for Discord received.
struct Received {
    request_line: String,
    body: String,
}

/// Answers one request on `listener` with `status` and a JSON `answer`, and returns what came.
fn answer_once(listener: &TcpListener, status: &str, answer: &str) -> Received {
    use std::io::{BufRead as _, Read as _, Write as _};

    let (stream, _) = listener.accept().expect("a connection");
    let mut reader = BufReader::new(stream.try_clone().expect("the stream"));
    let mut request_line = String::new();
    reader
        .read_line(&mut request_line)
        .expect("the request line");
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).expect("a header");
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().expect("a length");
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).expect("the body");
    let mut stream = stream;
    write!(
        stream,
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\
         connection: close\r\n\r\n{answer}",
        answer.len()
    )
    .expect("the answer");
    Received {
        request_line: request_line.trim_end().to_owned(),
        body: String::from_utf8(body).expect("a UTF-8 body"),
    }
}

#[test]
fn test_alert_needs_a_webhook() {
    let output = test_alert(None);
    assert_eq!(output.status.code(), Some(1), "no webhook: {output:?}");
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("DISCORD_WEBHOOK_URL isn't set"),
        "it says why: {output:?}"
    );
}

#[test]
fn test_alert_sends_one_card_and_says_so() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let address = listener.local_addr().expect("the bound address");
    let server = thread::spawn(move || answer_once(&listener, "200 OK", r#"{"id":"1"}"#));
    let output = test_alert(Some(&format!("http://{address}/api/webhooks/1/token")));
    let received = server.join().expect("the stand-in answers");
    assert!(output.status.success(), "Discord took it: {output:?}");
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "sent\n",
        "it says so"
    );
    assert_eq!(
        received.request_line, "POST /api/webhooks/1/token?wait=true&with_components=true HTTP/1.1",
        "a post to the webhook, with Components V2"
    );
    assert!(
        received.body.contains(r#""flags":32768"#) && received.body.contains("### Test alert"),
        "one sample card: {}",
        received.body
    );
}

#[test]
fn test_alert_fails_without_printing_the_webhook() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let address = listener.local_addr().expect("the bound address");
    let server = thread::spawn(move || {
        answer_once(
            &listener,
            "401 Unauthorized",
            r#"{"message":"Invalid Webhook Token","code":50027}"#,
        )
    });
    let output = test_alert(Some(&format!(
        "http://{address}/api/webhooks/1/private-token-value"
    )));
    server.join().expect("the stand-in answers");
    assert_eq!(output.status.code(), Some(1), "Discord refused: {output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Discord answered 401 Unauthorized: Invalid Webhook Token"),
        "it says what Discord answered: {stderr}"
    );
    assert!(
        !stderr.contains("private-token-value") && output.stdout.is_empty(),
        "the URL is a secret: {output:?}"
    );
}

#[test]
fn archive_key_prints_a_new_key_each_time() {
    let first = run(&["archive-key"]);
    assert!(first.status.success(), "archive-key succeeds: {first:?}");
    let text = String::from_utf8_lossy(&first.stdout).into_owned();
    let line = text
        .lines()
        .find(|line| line.starts_with("MIRRORWATCH_ARCHIVE_KEY="))
        .unwrap_or_else(|| panic!("a line for mirrorwatch.env: {text}"));
    assert!(
        line.starts_with("MIRRORWATCH_ARCHIVE_KEY=AGE-SECRET-KEY-PQ-1"),
        "an age post-quantum secret key: {line}"
    );
    assert!(
        text.lines()
            .next()
            .is_some_and(|comment| comment.starts_with("# Archive key ")),
        "a comment with the key's id first: {text}"
    );
    let second = run(&["archive-key"]);
    assert_ne!(first.stdout, second.stdout, "each run makes a new key");
}
