# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.3](https://github.com/265866/mirrorwatch/compare/v0.4.2...v0.4.3) - 2026-12-27

### Fixed

- *(web)* a tap no longer hits a message that has just appeared ([#21](https://github.com/265866/mirrorwatch/pull/21))

## [0.4.2](https://github.com/265866/mirrorwatch/compare/v0.4.1...v0.4.2) - 2026-12-27

### Fixed

- *(web)* a press on Refresh is no longer lost, and messages stay off dialogs ([#19](https://github.com/265866/mirrorwatch/pull/19))

## [0.4.1](https://github.com/265866/mirrorwatch/compare/v0.4.0...v0.4.1) - 2026-12-27

### Other

- *(web)* the dashboard answers to taps while it starts ([#17](https://github.com/265866/mirrorwatch/pull/17))

## [0.4.0](https://github.com/265866/mirrorwatch/compare/v0.3.0...v0.4.0) - 2026-12-26

### Added

- the dashboard looks and works like the owner's other dashboards ([#15](https://github.com/265866/mirrorwatch/pull/15))

### Other

- the dashboard sends about a third as much on a first visit ([#14](https://github.com/265866/mirrorwatch/pull/14))

## [0.3.0](https://github.com/265866/mirrorwatch/compare/v0.2.0...v0.3.0) - 2026-12-05

### Added

- keep release and model files in an encrypted S3-compatible bucket ([#9](https://github.com/265866/mirrorwatch/pull/9))

### Other

- count a download that breaks before its head as broken ([#11](https://github.com/265866/mirrorwatch/pull/11))

## [0.2.0](https://github.com/265866/mirrorwatch/compare/v0.1.0...v0.2.0) - 2026-12-05

### Added

- check several items at once, as many as parallel_checks sets ([#8](https://github.com/265866/mirrorwatch/pull/8))

### Fixed

- *(git)* give up on a server that doesn't answer within 60 s ([#7](https://github.com/265866/mirrorwatch/pull/7))
- *(git)* stop leaving a zombie process after every fetch ([#5](https://github.com/265866/mirrorwatch/pull/5))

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
