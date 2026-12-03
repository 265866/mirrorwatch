# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0](https://github.com/265866/mirrorwatch/releases/tag/v0.1.0) - 2026-12-03

The first release.

### Added

- Watch the GitHub repositories and Hugging Face models listed in a TOML watchlist, checking each
  once per pass, by default every hour.
- Keep each branch and tag a repository moves to under its own snapshot, so history that an owner
  force-pushes away stays kept, Git LFS files included.
- Keep release files and model revisions once each by SHA-256, checked against the digest the site
  lists, and compressed with zstd when that saves space.
- Alert on Discord, as cards, when an item is taken down, disappears, comes back, keeps failing or
  is force-pushed, and when free disk space runs low.
- A tailnet-only dashboard: status, disk use, alerts, the watchlist and settings; each
  repository's snapshots, code, history, diffs across force-pushes and releases; each model's
  revisions; and downloads of any file, commit, release, revision or whole repository.
- `mirrorwatch test-alert`, which sends one sample card to check the Discord webhook.
- A rootless Podman deploy kit that updates the image daily and goes back to the previous image
  when a new one isn't healthy.
