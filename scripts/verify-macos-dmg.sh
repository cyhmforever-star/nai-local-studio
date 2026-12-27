#!/usr/bin/env bash
# Check the app inside the exact installer, without launching it or opening Finder.
set -euo pipefail

[[ $# == 1 && -f "$1" && ! -L "$1" ]] || { echo 'Usage: bash scripts/verify-macos-dmg.sh <arm64.dmg>' >&2; exit 2; }
dmg=$1
[[ $dmg == /* ]] || dmg="$PWD/$dmg"
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
hdiutil verify "$dmg"
mount=$(mktemp -d "${TMPDIR:-/tmp}/nai-dmg.XXXXXXXX")
mounted=0
cleanup() {
  if (( mounted )); then hdiutil detach "$mount"; fi
  rmdir "$mount"
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$dmg"
mounted=1
app="$mount/NAI Local Studio.app"
plist="$app/Contents/Info.plist"
exe="$app/Contents/MacOS/nai-desktop-studio"
# macOS Bash 3.2 does not apply errexit to a bare [[ ... ]] condition.
[[ -d "$app" && ! -L "$app" && -f "$exe" && ! -L "$exe" ]] || exit 1
plutil -lint "$plist"
[[ $(plutil -extract CFBundleIdentifier raw -o - "$plist") == com.cyhm.nai-desktop-studio ]] || exit 1
[[ $(plutil -extract CFBundleShortVersionString raw -o - "$plist") == "$version" ]] || exit 1
[[ $(plutil -extract CFBundleExecutable raw -o - "$plist") == nai-desktop-studio ]] || exit 1
[[ $(lipo -archs "$exe") == arm64 ]] || exit 1
codesign --verify --deep --strict --verbose=2 "$app"
echo "Verified NAI Local Studio $version (macOS arm64) and its resource seal."
