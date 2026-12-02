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

```sh
docker run -d --name mirrorwatch --restart unless-stopped \
  ghcr.io/265866/mirrorwatch:<minor>
```

Replace `<minor>` with the latest release's minor version, such as `1.4`, so updates within it
arrive when you pull.

Podman takes the same arguments. Check the image first as [Verify a release](verifying-releases.md)
shows.

## Update

Pull the tag again and recreate the container:

```sh
docker pull ghcr.io/265866/mirrorwatch:<minor>
docker rm -f mirrorwatch
```

Then run the image again as above. To roll back, run the previous version's tag, such as `v1.4.1`.
