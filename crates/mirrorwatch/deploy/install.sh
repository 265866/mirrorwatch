#!/usr/bin/env bash
# Installs mirrorwatch into ~/services/mirrorwatch as a rootless Podman service, or updates the
# kit's files there. Running it again keeps mirrorwatch.toml, the secrets and the data.
#
#   ./install.sh                         use ghcr.io/265866/mirrorwatch:latest, updated daily
#   ./install.sh --image <ref>           use another registry image, updated daily
#   ./install.sh --local-image <ref>     use an image already in Podman, never pulled
set -euo pipefail

kit=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
home="$HOME/services/mirrorwatch"
image=ghcr.io/265866/mirrorwatch:latest
local_image=

while [ $# -gt 0 ]; do
  case "$1" in
    --image) image=${2:?--image needs an image reference}; shift 2 ;;
    --local-image) local_image=${2:?--local-image needs an image reference}; shift 2 ;;
    *) echo "usage: $0 [--image <ref> | --local-image <ref>]" >&2; exit 2 ;;
  esac
done

mkdir -p "$home/config" "$home/data" "$home/logs" "$home/secrets"
chmod 700 "$home/secrets"
install -m 755 "$kit/update.sh" "$home/update.sh"
install -m 644 "$kit/README.md" "$home/README.md"
if [ ! -f "$home/config/mirrorwatch.toml" ]; then
  install -m 644 "$kit/mirrorwatch.toml.example" "$home/config/mirrorwatch.toml"
fi
if [ ! -f "$home/secrets/mirrorwatch.env" ]; then
  install -m 600 "$kit/mirrorwatch.env.example" "$home/secrets/mirrorwatch.env"
fi

install -D -m 644 "$kit/quadlet/mirrorwatch.container" \
  "$HOME/.config/containers/systemd/mirrorwatch.container"
install -D -m 644 -t "$HOME/.config/systemd/user" \
  "$kit/systemd/mirrorwatch-update.service" "$kit/systemd/mirrorwatch-update.timer"

if [ -n "$local_image" ]; then
  podman tag "$local_image" localhost/mirrorwatch:current
  rm -f "$home/image"
else
  printf '%s\n' "$image" > "$home/image"
  if ! podman image exists localhost/mirrorwatch:current; then
    podman pull "$image"
    podman tag "$image" localhost/mirrorwatch:current
  fi
fi

systemctl --user daemon-reload
if [ -n "$local_image" ]; then
  systemctl --user disable --now mirrorwatch-update.timer 2>/dev/null || true
else
  systemctl --user enable --now mirrorwatch-update.timer
fi
systemctl --user restart mirrorwatch.service
echo "mirrorwatch is running. Edit $home/config/mirrorwatch.toml and $home/secrets/mirrorwatch.env."
