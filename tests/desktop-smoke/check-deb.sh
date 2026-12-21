#!/usr/bin/env bash
# Usage: tests/desktop-smoke/check-deb.sh <path to pgconsole .deb>
# Installs the package in fresh Ubuntu 22.04, Ubuntu 24.04 and Debian 12 containers, without
# recommended packages, and checks that every library the app's binaries link is then
# installed. So the package's Depends line alone must be enough. Needs Docker.
set -uo pipefail

deb=$(realpath "$1")
failed=0
for image in ubuntu:22.04 ubuntu:24.04 debian:12; do
  docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null ||
    { echo "FAIL $image: can't pull the image"; failed=1; continue; }
  if out=$(docker run --rm -v "$deb:/tmp/pgconsole.deb:ro" "$image" bash -c '
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq >/dev/null || exit 2
      apt-get install -y -qq --no-install-recommends /tmp/pgconsole.deb >/dev/null || exit 2
      for f in $(find /opt/pgconsole -maxdepth 1 -type f \( -name "*.so*" -o -perm -u+x \)); do
        ldd "$f" 2>/dev/null | grep "not found"
      done | sort -u | grep . && exit 1
      exit 0' 2>&1); then
    echo "PASS $image"
  else
    echo "FAIL $image"
    echo "$out" | grep -v "^debconf\|^N: \|unsandboxed" | sed 's/^/  /'
    failed=1
  fi
done
exit $failed
