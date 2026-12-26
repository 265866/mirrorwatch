# mirrorwatch

[![CI](https://github.com/265866/mirrorwatch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/265866/mirrorwatch/actions/workflows/ci.yml?query=branch%3Amain)
[![Latest release](https://img.shields.io/github/v/release/265866/mirrorwatch)](https://github.com/265866/mirrorwatch/releases/latest)

Keeps local copies of watched GitHub repositories and Hugging Face models, and alerts on Discord
when one is taken down.

mirrorwatch is for one person or a small group who want their own copy of GitHub repositories
and Hugging Face models that might be taken down, such as projects that draw DMCA notices. You
list what to watch in a TOML file. Every pass, by default once an hour, mirrorwatch checks each
item, keeps whatever changed, and posts to a Discord channel when an item is taken down,
disappears, comes back, or keeps failing.

A plain `git clone --mirror` that you update on a schedule loses history when an owner
force-pushes it away, which is how owners comply with a notice that names some files. mirrorwatch
never deletes: each ref that changed upstream is kept under its own snapshot. It only keeps what you
list, and only from the moment you list it, so it can't recover something taken down before that.
It keeps code and release files, not issues, pull requests or wikis. For a Hugging Face model it
keeps the `main` branch's revision at each pass, not other branches or revisions between passes,
and no datasets or Spaces. It checks items one at a time, so a large download delays the items
after it. Its dashboard has no login, so the deploy kit publishes it only on the host's Tailscale
address. It publishes nothing it keeps. Without tokens it still works, within
GitHub's 60 API requests an hour, and without the gated models Hugging Face holds back.

- **Keeps every version of a repository's code.** Each pass that sees a branch or tag move keeps
  the new ref under `refs/snapshots/<time>/`, including Git LFS files. See
  [Design](docs/design.md#architecture).
- **Keeps release files and model revisions.** Each file is stored once by its SHA-256, checked
  against the digest GitHub or Hugging Face lists when it lists one (GitHub doesn't for files
  uploaded before mid-2025), and compressed with zstd when that saves space.
- **Alerts on Discord.** A takedown alert names the reason and links the DMCA notice GitHub
  publishes. A force-push alert lists each ref it moved and how many commits it dropped. Each
  change alerts once, not every pass.
- **Spends little of the sites' limits.** An unchanged repository costs one counted API request
  and a `git ls-remote`. Its releases cost a conditional request, which GitHub doesn't count when
  it comes with a token.
- **A dashboard.** Status, disk use and alerts; each repository's snapshots, code, history,
  diffs across force-pushes and releases; each model's revisions; downloads of any file, commit
  or the whole repository; and watchlist edits. It's served on the Tailscale address, port 3006.
- **Records everything in SQLite.** `mirrorwatch.db` holds each item's status and last check,
  and every ref change, release, model revision, stored file, alert and pass, ready for a
  dashboard to read.

[![The dashboard's overview with invented data: eight watched items, one repository taken down by a DMCA notice, one deleted, two items failing their checks, and the data disk's free space](docs/screenshots/overview-desktop.png)](docs/usage.md#screenshots)

The [screenshots](docs/usage.md#screenshots) show every page of the dashboard, on a desktop and a
phone, with invented data.

A takedown alert, as the text of the card Discord shows, for a made-up repository:

```text
example-org/emulator was taken down
Reason: dmca. Notice: https://github.com/github/dmca/blob/master/2026/12/2026-12-01-example.md
Site       github.com/example-org/emulator
Kept       14 snapshots, 6 release files
Last kept  2 hours ago
mirrorwatch · December 1, 2026 18:46
```

## Quick start

You need Linux with Podman 5, systemd user services, and git, plus disk space for what you watch:
code is small, while a large model can take hundreds of GB. The dashboard is published on the
host's Tailscale address, so you need Tailscale on the host and on the device you browse from.

1. Get the deploy kit:

   ```sh
   git clone https://github.com/265866/mirrorwatch.git
   ```

2. Let your user's services run without a login session, then install:

   ```sh
   loginctl enable-linger "$USER"
   mirrorwatch/crates/mirrorwatch/deploy/install.sh
   ```

   This pulls `ghcr.io/265866/mirrorwatch:latest`, creates `~/services/mirrorwatch`, and starts
   the `mirrorwatch` user service, which checks daily for a new image.

3. Put your credentials in `~/services/mirrorwatch/secrets/mirrorwatch.env`, then run
   `systemctl --user restart mirrorwatch`. Each is optional:
   - `GITHUB_TOKEN`: a [fine-grained token](https://github.com/settings/personal-access-tokens)
     with no permissions added. It raises the API limit from 60 to 5,000 requests an hour.
   - `HF_TOKEN`: a Hugging Face read token, for gated models whose terms you accepted.
   - `DISCORD_WEBHOOK_URL`: the channel's webhook. Without it, alerts only reach the log.

4. Add what to watch on the dashboard's Watchlist page, at the address `install.sh` printed,
   such as `http://100.64.0.1:3006/`. It writes `~/services/mirrorwatch/config/mirrorwatch.toml`,
   which you can also edit by hand; the next pass reads it, with no restart:

   ```toml
   [[github]]
   repo = "owner/name"
   note = "why it's on the list"

   [[huggingface]]
   model = "owner/name"
   ```

5. Check it's running on the dashboard's overview, or from the shell:

   ```sh
   systemctl --user status mirrorwatch
   tail ~/services/mirrorwatch/logs/container.log
   ```

   A pass logs `finished a pass items=<n> failures=0`.

A restart loses nothing: an interrupted download starts over at the next pass, and items are only
checked while it runs. The kit's [README](crates/mirrorwatch/deploy/README.md) covers what runs,
where the data lives, how to read it back, and how to remove the service. To run the image
without the kit, see [Container image](docs/install.md), and check the image first as
[Verify a release](docs/verifying-releases.md) shows.

## Documentation

- [Use mirrorwatch](docs/usage.md): what each dashboard page shows and does, with screenshots.
- [Container image](docs/install.md): the image's tags and digest, and a reference `docker run`.
- [Verify a release](docs/verifying-releases.md): check that a download came from this repository.
- [Design](docs/design.md): the goals, the architecture, and the decisions behind them.
- [Stability](docs/stability.md): what a release can change, and what to read before you upgrade.
- [Contributing](CONTRIBUTING.md): set up, run the checks, and send a change.
- [Security policy](SECURITY.md): how to report a vulnerability.
- [Changelog](CHANGELOG.md): what changed in each release.

## License

Released under either the [MIT License](LICENSE-MIT) or the [Apache License 2.0](LICENSE-APACHE), at
your option.

The image holds the licenses of the crates it is built with in
`/usr/share/doc/mirrorwatch/THIRD-PARTY-LICENSES.html`.
