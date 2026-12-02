# The build stage reads rust-toolchain.toml, so the image builds with the same Rust as CI. trellis's
# Renovate moves the pinned digests, and they arrive with trellis updates. `just notices` writes
# the license notices under target/ first; `just image` and the workflows run it.
#
# The build stages run on the builder's own platform and cross-compile for the image's, so one
# runner builds every architecture without emulating one; the final stage only copies files,
# apart from the apt install, which runs on the image's platform, under QEMU for another.
FROM --platform=$BUILDPLATFORM docker.io/library/rust:slim-trixie@sha256:6f14b2b4b278ec0d50aa1d69541c304ce0f95e0f6268487aa9924af1c2e9aebe AS build
ARG BUILDARCH
ARG TARGETARCH
WORKDIR /src
# Another architecture needs Debian's cross gcc, which links the program and which cc finds on its
# own to build the C code some crates have.
RUN if [ "$TARGETARCH" != "$BUILDARCH" ]; then \
      case "$TARGETARCH" in \
        amd64) gcc=gcc-x86-64-linux-gnu ;; \
        arm64) gcc=gcc-aarch64-linux-gnu ;; \
        *) echo "error: no cross gcc for $TARGETARCH" >&2; exit 1 ;; \
      esac; \
      apt-get update && apt-get install --yes --no-install-recommends "$gcc" "libc6-dev-$TARGETARCH-cross" \
        && rm -rf /var/lib/apt/lists/*; \
    fi
COPY . .
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64 ;; \
      arm64) arch=aarch64 ;; \
      *) echo "error: no Rust target for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    target="$arch-unknown-linux-gnu"; \
    if [ "$TARGETARCH" != "$BUILDARCH" ]; then \
      export "CARGO_TARGET_$(echo "$target" | tr 'a-z-' 'A-Z_')_LINKER=$arch-linux-gnu-gcc"; \
    fi; \
    rustup toolchain install --no-self-update && rustup target add "$target" \
      && cargo build --locked --release --package mirrorwatch --target "$target" \
      && cp "target/$target/release/mirrorwatch" /mirrorwatch
# The image runs as a non-root user, so its license files must be readable by all, whatever modes
# the checkout and `just notices` gave them. COPY --chmod would set the directory BuildKit creates
# to the same mode, which the user can't enter.
RUN install -D --mode=644 --target-directory=/licenses target/THIRD-PARTY-LICENSES.html target/THIRD-PARTY-LICENSES-WEB.txt LICENSE-MIT LICENSE-APACHE

# The web UI builds with the Bun version the workflows and CONTRIBUTING.md pin, from its lockfile.
# Its whole directory goes in before the install, so the install reads the same bunfig.toml and
# .npmrc as `just web-install`. As there, it fails if bun.lock is missing, since the install would
# then pick the versions itself, and if a package provides a `bun` or `bunx` command, which
# `bun run build` would run instead of this image's Bun.
FROM --platform=$BUILDPLATFORM docker.io/oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS web
WORKDIR /web
COPY crates/mirrorwatch/web/ ./
RUN if [ ! -f bun.lock ]; then \
      echo "error: the web UI has no bun.lock to install from" >&2; exit 1; \
    fi \
      && bun install --frozen-lockfile \
      && if [ -e node_modules/.bin/bun ] || [ -e node_modules/.bin/bunx ]; then \
           echo "error: node_modules/.bin holds a bun or bunx command, so the build would run on that Bun and not this image's; see CONTRIBUTING.md" >&2; exit 1; \
         fi
RUN bun run build

# The image answer's packages need apt, so the image is Debian slim, set up as distroless's
# cc-debian13:nonroot is: its libraries, certificates, time zones and MIME types, its nonroot user
# and group 65532 with an empty /home/nonroot that only that user can enter, and its environment
# and working directory. A binary that runs on one runs the same on the other. The packages are
# Debian's newest when the image builds, so the release workflow rebuilds the latest release's
# image when Debian updates them.
FROM docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN export DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get full-upgrade --yes \
    && apt-get install --yes --no-install-recommends ca-certificates libgomp1 libssl3t64 libstdc++6 \
      media-types netbase tzdata tzdata-legacy git git-lfs \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
    && groupadd --gid 65532 nonroot \
    && useradd --uid 65532 --gid 65532 --comment nonroot --home-dir /home/nonroot --no-create-home \
      --shell /sbin/nologin nonroot \
    && install --directory --mode=700 --owner=65532 --group=65532 /home/nonroot
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
USER 65532
WORKDIR /home/nonroot
LABEL org.opencontainers.image.source="https://github.com/265866/mirrorwatch" \
      org.opencontainers.image.description="Keeps local copies of watched GitHub repositories and Hugging Face models, and alerts on Discord when one is taken down." \
      org.opencontainers.image.licenses="MIT OR Apache-2.0"
COPY --from=build /licenses/ /usr/share/doc/mirrorwatch/
COPY --from=build /mirrorwatch /usr/local/bin/mirrorwatch
# The service reads MIRRORWATCH_WEB_DIR to find the web UI it serves.
COPY --from=web /web/dist /usr/share/mirrorwatch/web
ENV MIRRORWATCH_WEB_DIR=/usr/share/mirrorwatch/web
ENTRYPOINT ["/usr/local/bin/mirrorwatch"]
