#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
# SPDX-License-Identifier: AGPL-3.0-or-later

# Package an already signed and stapled app. Signing/notarizing the resulting
# image belongs to macos-sign.sh; this script needs no signing credentials.
set -euo pipefail
[ "$(uname -s)" = Darwin ] || exit 1
[ "$#" -eq 2 ] || { printf 'usage: macos-dmg.sh <app> <output.dmg>\n' >&2; exit 1; }
app=$1
output=$2
[ -d "$app/Contents" ] || exit 1
[ ! -e "$output" ] || { printf 'Refusing to overwrite %s\n' "$output" >&2; exit 1; }
root=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/novamira-dmg.XXXXXX")
device=
cleanup() {
  if [ -n "$device" ] && [ -e "$device" ]; then
    hdiutil detach -force "$device" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
# hdiutil on hosted runners fails now and then with "Resource busy" (status
# 16). Every image step below starts from a clean target, so it is repeated
# before packaging fails.
retry() {
  local attempt=1
  until "$@"; do
    [ "$attempt" -lt 4 ] || return 1
    printf 'macos-dmg: %s %s failed (attempt %s of 4), retrying\n' "$1" "${2:-}" "$attempt" >&2
    sleep $((attempt * 10))
    attempt=$((attempt + 1))
  done
}
create_image() {
  rm -f "$work/writable.dmg"
  hdiutil create -quiet -fs HFS+ -format UDRW -volname "Novamira HQ" \
    -srcfolder "$work/source" "$work/writable.dmg"
}
# The image is addressed by its device node from here on. A mount point says
# nothing once the volume is gone, while the node exists exactly as long as
# the image is attached.
attach_image() {
  device=$(hdiutil attach -nobrowse -noautoopen -mountpoint "$work/mount" \
    "$work/writable.dmg" | awk 'NR == 1 { print $1 }')
  [ -b "$device" ]
}
# Detaching is done when the device is gone, whoever removed it: a detach of
# an image that is no longer attached fails, forced or not, and repeating it
# never succeeds. Finder or Spotlight can also keep the image busy after the
# layout has been written and synced; a forced detach then follows, and the
# converted image is verified, signed and notarized afterwards. hdiutil's own
# message is left visible so a failed release says which case it was.
detach_image() {
  [ -e "$device" ] || return 0
  hdiutil detach "$device" && return 0
  sync
  hdiutil detach -force "$device" && return 0
  [ ! -e "$device" ]
}
convert_image() {
  rm -f "$output"
  hdiutil convert -quiet "$work/writable.dmg" -format UDZO -imagekey zlib-level=9 -o "$output"
}
mkdir -p "$work/source/.background" "$work/mount"
ditto "$app" "$work/source/Novamira HQ.app"
ln -s /Applications "$work/source/Applications"
swift "$root/scripts/macos/dmg-background.swift" "$work/source/.background/install.png"
retry create_image
retry attach_image
# Finder writes .DS_Store in the image, not inside the signed application.
osascript "$root/scripts/macos/dmg-layout.applescript" "$work/mount"
sync
retry detach_image
device=
retry convert_image
retry hdiutil verify "$output"
