//! Where the dashboard listens and what it serves.

use std::net::SocketAddr;
use std::path::PathBuf;

/// Where the dashboard listens and what it serves.
#[derive(Debug, Clone)]
pub struct WebSettings {
    /// The address the dashboard listens on.
    pub listen: SocketAddr,
    /// The built web UI, or `None` to serve only the API.
    pub web_dir: Option<PathBuf>,
    /// Host names the dashboard answers besides addresses and Tailscale names.
    pub allowed_hosts: Vec<String>,
}
