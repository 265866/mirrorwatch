# The mirrorwatch deployment

This directory is the deployment of [mirrorwatch](https://github.com/265866/mirrorwatch) on one
host, as a rootless Podman container that systemd runs. Its source is
`crates/mirrorwatch/deploy/` in that repository. `install.sh` copies it to
`~/services/mirrorwatch`, so change it in the repository and run `install.sh` again.

## Install

You need Podman 5 with Quadlet, systemd user services, and lingering for your user, so the service
runs without a login session:

```sh
loginctl enable-linger "$USER"
```

From a checkout of the repository:

```sh
crates/mirrorwatch/deploy/install.sh
```

That pulls `ghcr.io/265866/mirrorwatch:latest`, starts the service, and prints the dashboard's
address: this host's Tailscale IPv4 address, port 3006. Pass `--dashboard <ip:port>` to publish
it elsewhere. To run an image you built
yourself, such as with `podman build -t localhost/mirrorwatch:dev .` in the repository, pass
`--local-image localhost/mirrorwatch:dev` instead; the daily update then stays off.

Then edit the two files it created, which a later `install.sh` never overwrites:

1. `~/services/mirrorwatch/secrets/mirrorwatch.env`: the GitHub token, the Hugging Face token,
   the Discord webhook, and for a bucket, its keys and the archive key. Restart the service after editing it:
   `systemctl --user restart mirrorwatch`.
2. `~/services/mirrorwatch/config/mirrorwatch.toml`: the watchlist and settings. The service
   reads it again before each pass, so it needs no restart. A mistake in it alerts once, and the
   service keeps the last version that worked. Set `dashboard_url` to the address `install.sh`
   printed, such as `http://100.64.0.1:3006`, so alerts link the dashboard's pages.

Then send a test alert, which goes straight to the webhook and prints `sent` or why it failed:

```sh
podman exec mirrorwatch /usr/local/bin/mirrorwatch test-alert
```

It fails when `DISCORD_WEBHOOK_URL` isn't set; restart the service after setting it, so the
container has it.

## Alerts

Each alert is one Discord card: the title, a short description, and fields, such as the item's
page on its site, what mirrorwatch kept, and when. Its color says how much it matters:

| Color | Severity | Alerts |
| --- | --- | --- |
| Red | Critical | An item was taken down or is gone; the data disk is low on space. |
| Amber | Warning | An item failed 3 checks in a row; a branch was force-pushed or a tag moved off its history; `mirrorwatch.toml` can't be used. |
| Green | Recovered | An item is available or kept again; the disk has space again. |
| Blue | Info | A test alert, or an alert queued before cards, shown as its old text. |

A force-push alert lists each ref with its old and new commit and how many commits the push
dropped, and names the snapshot that keeps the old history. With `dashboard_url` set, each ref
links its comparison on the dashboard. Alerts are queued in the database first, so one Discord
refuses, or an outage, waits for the next try. A card Discord refuses doesn't hold back the alerts
after it. The dashboard's Alerts page shows the same cards,
and what you've seen there is shared by every device.

## What runs

- `mirrorwatch.service`, from `~/.config/containers/systemd/mirrorwatch.container`, runs
  `localhost/mirrorwatch:current` with a read-only root file system and no capabilities. It
  publishes the dashboard only on the address `install.sh` wrote into the unit. The dashboard has
  no login, so anyone who can reach that address can edit the watchlist and download what's kept.
  It answers only IP addresses, one-label names and `*.ts.net` names; to reach it by another
  name, list the name in `MIRRORWATCH_ALLOWED_HOSTS` in `secrets/mirrorwatch.env`. At boot,
  if Tailscale hasn't given the host its address yet, publishing the port fails and systemd
  retries every 30 s until it can. Its healthcheck runs `mirrorwatch health`, which fails when the service hasn't
  written its heartbeat, `/tmp/mirrorwatch.heartbeat` in the container, for two minutes, and
  systemd restarts it.
- `mirrorwatch-update.timer` runs `update.sh` daily at about 04:40. It pulls the image named in
  `image`, and restarts the service when the image changed. When the new image doesn't come up
  healthy, it goes back to the previous one, tagged `localhost/mirrorwatch:previous`, and skips
  the bad image until the tag moves to another.

## Layout

| Path | Holds |
| --- | --- |
| `config/mirrorwatch.toml` | The watchlist and settings, which the dashboard edits too. The container mounts the directory writable, so an edit saved by any editor is seen, and the dashboard's edits land here. |
| `secrets/mirrorwatch.env` | The tokens and the webhook. Mode 600. |
| `data/mirrorwatch.db` | SQLite: each item's status and last check, every ref change, release, model revision, stored file, alert and pass. |
| `data/git/github/<owner>/<name>.git` | A bare repository per GitHub repository. Every ref that changed upstream is under `refs/snapshots/<UTC time>/`. |
| `data/blobs/sha256/` | Release files and model files, one per SHA-256, with `.zst` when stored compressed. |
| `data/tmp/` | Downloads in progress. Emptied at the start of each pass. |
| `data/cloud-tmp/` | Files being copied back from the bucket, and the database copy on its way up. |
| `image` | The registry image `update.sh` pulls. Absent when the install uses a local image. |
| `bad-image` | The id of an image that failed its healthcheck, which `update.sh` won't try again. |
| `logs/container.log` | The service's output, at most 10 MB. |
| `logs/operations.log` | What `update.sh` did. |

## Check the service

```sh
systemctl --user status mirrorwatch
tail -f ~/services/mirrorwatch/logs/container.log
sqlite3 ~/services/mirrorwatch/data/mirrorwatch.db \
  'SELECT key, availability, last_success_at, last_error FROM items'
```

## Read what it kept

Each snapshot holds only the refs that changed in it. A repository's state at a snapshot is its
refs there, plus each ref from an earlier snapshot that `git_ref_changes` in the database doesn't
show as changed or deleted since. To copy every snapshot into a working repository:

```sh
git init restored
cd restored
git fetch ~/services/mirrorwatch/data/git/github/<owner>/<name>.git \
  'refs/snapshots/*:refs/remotes/snapshots/*'
git branch --remotes
```

Check out a snapshot's branch, such as `snapshots/20261201T184646Z/heads/main`, to see it.

A stored file's content is the file itself, or `zstd -d` of the `.zst` file. A file only the
bucket holds, under `[storage]` in `cloud` mode, downloads from the dashboard.

## Keep files in a bucket

[Keep files in a bucket](../../../docs/install.md#keep-files-in-a-bucket) says how. Make the
archive key with the image the service runs:

```sh
podman run --rm localhost/mirrorwatch:current archive-key
```

Put its `MIRRORWATCH_ARCHIVE_KEY=` line and the bucket's keys in `secrets/mirrorwatch.env`, keep a
copy of the key apart from this host, and restart the service.

## Remove it

```sh
systemctl --user disable --now mirrorwatch-update.timer
systemctl --user stop mirrorwatch
rm ~/.config/containers/systemd/mirrorwatch.container \
  ~/.config/systemd/user/mirrorwatch-update.{service,timer}
systemctl --user daemon-reload
```

That leaves `~/services/mirrorwatch` and its data in place. Delete the directory to remove them too.
