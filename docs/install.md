# Container image

Read this page to run mirrorwatch on your server. It shows how to run the container image
and how to update it.

The image is `ghcr.io/265866/mirrorwatch`, for Linux on x86-64.

Each release pushes three tags, such as these for 1.4.2:

| Tag | Follows |
| --- | --- |
| `v1.4.2`, the version | That release only |
| `1.4`, the minor version | The latest patch release of 1.4 |
| `latest` | The latest release |

The image holds Debian packages: `git`, `git-lfs`. A weekly check rebuilds the latest release's
image when Debian has updated a package in it, and moves its three tags to the rebuilt image, so
pulling the tag again brings Debian's fixes. The release's notes name each rebuilt image's digest.

## Run the image

The image runs as user 65532 and writes to `/data`, and to `/tmp`, where it keeps the heartbeat
`mirrorwatch health` reads; with `--read-only`, give it a `tmpfs` there. It reads its settings
from `/config/mirrorwatch.toml`, or the file `MIRRORWATCH_CONFIG` names, and its credentials from
the environment. Create a `data` directory that user can write, and `config/mirrorwatch.toml` from
[the example](../crates/mirrorwatch/deploy/mirrorwatch.toml.example). Mount the directory rather
than the file, so an edit saved by any editor reaches the running container:

```sh
docker run -d --name mirrorwatch --restart unless-stopped --read-only --tmpfs /tmp \
  -v "$PWD/config:/config:ro" \
  -v "$PWD/data:/data" \
  -e GITHUB_TOKEN -e HF_TOKEN -e DISCORD_WEBHOOK_URL \
  --health-cmd '/usr/local/bin/mirrorwatch health' --health-interval 60s \
  ghcr.io/265866/mirrorwatch:<minor>
```

Replace `<minor>` with the latest release's minor version, such as `1.4`, so updates within it
arrive when you pull. On a host with systemd and Podman, the
[deploy kit](../crates/mirrorwatch/deploy/README.md) does this for you.

Podman takes the same arguments. Check the image first as [Verify a release](verifying-releases.md)
shows.

## Update

Pull the tag again and recreate the container:

```sh
docker pull ghcr.io/265866/mirrorwatch:<minor>
docker rm -f mirrorwatch
```

Then run the image again as above. To roll back, run the previous version's tag, such as `v1.4.1`.
