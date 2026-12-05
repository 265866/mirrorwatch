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
  -e S3_ACCESS_KEY_ID -e S3_SECRET_ACCESS_KEY -e MIRRORWATCH_ARCHIVE_KEY \
  --health-cmd '/usr/local/bin/mirrorwatch health' --health-interval 60s \
  ghcr.io/265866/mirrorwatch:<minor>
```

Replace `<minor>` with the latest release's minor version, such as `1.4`, so updates within it
arrive when you pull. On a host with systemd and Podman, the
[deploy kit](../crates/mirrorwatch/deploy/README.md) does this for you.

Podman takes the same arguments. Check the image first as [Verify a release](verifying-releases.md)
shows.

## Keep files in a bucket

Release and model files can go to any S3-compatible bucket, such as Backblaze B2, Cloudflare R2,
Wasabi or Amazon S3, encrypted on your server first. Git mirrors always stay on the data disk.

1. Create a private bucket, and an access key that can read, write, list and delete in that bucket
   only. In Backblaze B2, that is an application key restricted to the bucket. B2 keeps every
   version of an object unless told otherwise; set the bucket's lifecycle to keep only the last
   version, since mirrorwatch replaces only its database copy.
2. Make an archive key:

   ```sh
   docker run --rm ghcr.io/265866/mirrorwatch:<minor> archive-key
   ```

   It prints a comment with the key's id and a `MIRRORWATCH_ARCHIVE_KEY=` line. Keep a copy of
   that line somewhere other than this server, such as a password manager. Without it, nothing in
   the bucket can be read, by mirrorwatch or anyone else.
3. Give the container the three secrets, beside the others: `-e S3_ACCESS_KEY_ID
   -e S3_SECRET_ACCESS_KEY -e MIRRORWATCH_ARCHIVE_KEY`.
4. Set `[storage]` in `mirrorwatch.toml`, as
   [the example](../crates/mirrorwatch/deploy/mirrorwatch.toml.example) shows, or on the
   dashboard's Settings page, which tests the bucket before it saves. The dashboard can change
   these settings only if the config directory is mounted writable.

Start with `mode = "both"`, which uploads every file and deletes nothing. Once the Settings page
shows every file on both, switch to `"cloud"` to free the data disk: each file's local copy goes
once its upload is confirmed. `"local"` copies files back, when the disk has room beside
`reserve_gb`.

Once a file is uploaded, the endpoint, bucket, prefix and archive key can't change, since the
uploaded files couldn't be found or read otherwise. To leave the bucket, set `"local"`, wait until
every file is back on the data disk, then clear the bucket settings.

To recover after losing the data disk, get `<prefix>/mirrorwatch.db.age` from the bucket, decrypt
it with the archive key (`age -d -i key.txt`, where `key.txt` holds the `AGE-SECRET-KEY-PQ-1…`
value, with `age` 1.3 or later), and put it in the new data directory as `mirrorwatch.db`. Start
the service with the same `[storage]` settings and archive key in `"cloud"` mode, and it reads
every file from the bucket.

## Update

Pull the tag again and recreate the container:

```sh
docker pull ghcr.io/265866/mirrorwatch:<minor>
docker rm -f mirrorwatch
```

Then run the image again as above. To roll back, run the previous version's tag, such as `v1.4.1`.
