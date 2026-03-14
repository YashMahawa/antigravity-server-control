#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUNDLE_DIR="$ROOT_DIR/xvfb_local"
TARGET_DIR="$BUNDLE_DIR/root"

if [[ -x "$TARGET_DIR/usr/bin/Xvfb" ]]; then
    printf '%s\n' "$TARGET_DIR/usr/bin/Xvfb"
    exit 0
fi

command -v dpkg-deb >/dev/null 2>&1 || {
    echo "dpkg-deb is required to unpack the local Xvfb bundle." >&2
    exit 1
}

mkdir -p "$TARGET_DIR"

shopt -s nullglob
DEBS=("$BUNDLE_DIR"/*.deb)
shopt -u nullglob

if [[ ${#DEBS[@]} -eq 0 ]]; then
    echo "No .deb files found in $BUNDLE_DIR" >&2
    exit 1
fi

for deb in "${DEBS[@]}"; do
    dpkg-deb -x "$deb" "$TARGET_DIR"
done

if [[ ! -x "$TARGET_DIR/usr/bin/Xvfb" ]]; then
    echo "Xvfb was not found after extracting the local bundle." >&2
    exit 1
fi

printf '%s\n' "$TARGET_DIR/usr/bin/Xvfb"
