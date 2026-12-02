# Verify a release

The [release workflow](../.github/workflows/release.yml) builds every release on GitHub Actions
from its tag and attests where it came from. Check that before you run it.

## Find the digest

Each release's notes on GitHub name the image by its digest, such as
`ghcr.io/265866/mirrorwatch@sha256:<digest>`. Verify that digest and run it.
A tag such as `latest` or `1.4` can move to another image after you check it; a digest can't.

When Debian updates a package in the latest release's image, the release workflow rebuilds it
from the release's tag, signs it the same way and adds a line to the release's notes
that names the rebuilt image's digest. Take the newest line's digest.
The rebuild runs on `main`, so its attestation names the commit `main` was at then, not the
release's tag, which names the commit it was built from.

## Check the signature

With [cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
cosign verify ghcr.io/265866/mirrorwatch@sha256:<digest> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/265866/mirrorwatch/.github/workflows/release.yml@refs/heads/main
```

It fails unless this repository's `release.yml`, running on `main`, signed that image.

## Check the attestation

With the [GitHub CLI](https://cli.github.com/), signed in with `gh auth login`:

```sh
gh attestation verify oci://ghcr.io/265866/mirrorwatch@sha256:<digest> \
  --repo 265866/mirrorwatch \
  --signer-workflow 265866/mirrorwatch/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

The release workflow runs both checks on the digest before it tags the image with its version,
minor and `latest`, so every tag names an image that passed them.

## Run the digest

```sh
docker run --rm ghcr.io/265866/mirrorwatch@sha256:<digest>
```
