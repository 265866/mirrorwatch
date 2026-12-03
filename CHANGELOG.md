# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0](https://github.com/265866/mirrorwatch/releases/tag/v0.1.0) - 2026-12-03

### Added

- *(web)* open every release and model file in the inline panel
- *(web)* start deleted files closed in diffs
- send alerts as Discord cards and show them on the Alerts page
- *(web)* fit every width and settle the last review points
- *(web)* refine the dashboard after the sixth review
- *(core)* record when an item started failing
- *(web)* make the dashboard consistent
- *(core)* show a repository file as text in the browser
- *(web)* act on the fourth design review
- *(core)* look up names and download releases and revisions as tar
- *(web)* act on the third design review
- *(web)* act on the second design review
- *(core)* check one item on request
- *(web)* act on the first design review
- *(core)* store force-pushes and measure each mirror
- *(web)* redesign the dashboard
- *(core)* mark force-pushes and add history, compare and resolve views
- *(web)* add the dashboard
- *(deploy)* publish the dashboard on the host's Tailscale address
- *(core)* serve a dashboard API beside the passes
- *(deploy)* add a rootless Podman deploy kit
- *(core)* watch GitHub repositories and Hugging Face models for takedowns

### Fixed

- let alerts past a card Discord refuses
- *(web)* keep the last folder or file on screen while the next loads
- *(web)* line the phone watchlist switch up with the trash
- *(core)* show watchlist edits on the dashboard at once

### Other

- add the web UI's TypeScript settings from trellis
- generate from trellis
