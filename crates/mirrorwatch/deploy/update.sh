#!/usr/bin/env bash
# Pulls the image named in ~/services/mirrorwatch/image and restarts mirrorwatch when it changed.
# When the new image doesn't come up healthy, it goes back to the previous one and records the bad
# image in bad-image, so later runs skip it until the tag moves to another image. When the previous
# image fails too, the cause is elsewhere, such as the configuration, and nothing is recorded.
set -euo pipefail

home="$HOME/services/mirrorwatch"
log="$home/logs/operations.log"

say() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$log"
}

if [ ! -f "$home/image" ]; then
  say "no $home/image: this install uses a local image, so there is nothing to pull"
  exit 0
fi
image=$(cat "$home/image")
if ! podman pull --quiet "$image" > /dev/null; then
  say "couldn't pull $image"
  exit 1
fi
current=$(podman image inspect --format '{{.Id}}' localhost/mirrorwatch:current 2> /dev/null || true)
pulled=$(podman image inspect --format '{{.Id}}' "$image")
if [ "$current" = "$pulled" ]; then
  exit 0
fi
if [ -f "$home/bad-image" ] && [ "$(cat "$home/bad-image")" = "$pulled" ]; then
  exit 0
fi

if [ -n "$current" ]; then
  podman tag "$current" localhost/mirrorwatch:previous
fi
podman tag "$image" localhost/mirrorwatch:current
say "updating to $image ($pulled)"
if systemctl --user restart mirrorwatch.service; then
  rm -f "$home/bad-image"
  podman image prune --force > /dev/null
  say "updated; the new image is healthy"
  exit 0
fi

printf '%s\n' "$pulled" > "$home/bad-image"
if [ -z "$current" ]; then
  say "the new image isn't healthy, and there is no previous image to go back to"
  exit 1
fi
say "the new image isn't healthy; going back to $current"
podman tag localhost/mirrorwatch:previous localhost/mirrorwatch:current
if ! systemctl --user restart mirrorwatch.service; then
  rm -f "$home/bad-image"
  say "the previous image isn't healthy either, so the image isn't the cause; check the log"
fi
exit 1
