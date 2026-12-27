#!/usr/bin/env bash
# Offline Apple Silicon acceptance for one marked commit. Never pushes or publishes.
set +x
set -euo pipefail
umask 077
unset CDPATH BASH_ENV ENV TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH
unset TAURI_PRIVATE_KEY TAURI_PRIVATE_KEY_PASSWORD TAURI_PRIVATE_KEY_PATH
export -n TAURI_SIGNING_PRIVATE_KEY_PASSWORD

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
[[ $# == 2 && $1 == /* && $2 == /* ]] ||
  fail 'Usage: bash scripts/prepare-local-macos.sh /new/output/directory /path/to/official.key'
destination=$1
key=$2
[[ ! -e "$destination" && ! -L "$destination" && -d "${destination%/*}" ]] ||
  fail 'Expected an unused destination with an existing parent directory'

# Use only the toolchain and offline caches. In particular, never inherit a
# signing variable, GitHub credential, node preload or custom Cargo target.
PATH="$PATH:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin"
run() {
  /usr/bin/env -i PATH="$PATH" HOME="$HOME" LANG=en_US.UTF-8 CI=true \
    GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0 GIT_ALLOW_PROTOCOL=file \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    COREPACK_ENABLE_NETWORK=0 npm_config_offline=true npm_config_userconfig=/dev/null \
    CARGO_NET_OFFLINE=true CARGO_BUILD_JOBS=4 CARGO_PROFILE_DEV_DEBUG=0 RUSTUP_AUTO_INSTALL=0 \
    COPYFILE_DISABLE=1 "$@"
}
[[ $(run /usr/bin/uname -sm) == 'Darwin arm64' ]] || fail 'Use an Apple Silicon Mac in native mode'
python=''
for candidate in "${PYTHON:-python3}" python3.14 python3.13 python3.12 python3.11 /opt/homebrew/bin/python3; do
  if run "$candidate" -IB -c 'import tomllib' >/dev/null 2>&1; then python=$candidate; break; fi
done
[[ -n "$python" ]] || fail 'Python 3.11+ is required'
root=$(run git rev-parse --show-toplevel)
[[ "$0" -ef "$root/scripts/prepare-local-macos.sh" ]] || fail 'Run the checked-out preparation script'
cd "$root"
commit=$(run git rev-parse --verify 'HEAD^{commit}')
[[ $commit =~ ^[0-9a-f]{40}$ ]] || fail 'Expected a full Git commit SHA'

check_source() {
  local current tracked remote mode
  current=$(run git rev-parse --verify 'HEAD^{commit}')
  tracked=$(run git -c core.fsmonitor=false status --porcelain --untracked-files=no)
  [[ "$current" == "$commit" && -z "$tracked" ]] || fail 'HEAD changed or tracked files are dirty'
  for mode in fetch push; do
    if [[ $mode == fetch ]]; then remote=$(run git remote get-url --all origin)
    else remote=$(run git remote get-url --push --all origin); fi
    case "${remote%.git}" in
      https://github.com/cyhmforever-star/nai-local-studio|git@github.com:cyhmforever-star/nai-local-studio|ssh://git@github.com/cyhmforever-star/nai-local-studio) ;;
      *) fail 'Expected the official origin' ;;
    esac
  done
  run git merge-base --is-ancestor refs/remotes/origin/main "$commit" ||
    fail 'The local origin/main must be an ancestor of the candidate'
  [[ $(run git show -s --format=%s "$commit") == 'release(local-macos): '* ]] ||
    fail 'Expected a release(local-macos) commit'
  [[ ! -e "$destination" && ! -L "$destination" ]] || fail 'Destination already exists'
}

check_key() {
  # Only the Tauri signer opens the private file. Check metadata and compare the
  # adjacent public key with the pinned committed configuration, never a build output.
  run git cat-file blob "$commit:src-tauri/tauri.conf.json" | run "$python" -IB -c '
import json, os, stat, sys
from pathlib import Path
key = Path(sys.argv[1])
public = Path(str(key) + ".pub")
try:
    info = key.lstat()
    pub = public.lstat()
    if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.geteuid() or info.st_nlink != 1 or not info.st_size
            or not stat.S_ISREG(pub.st_mode) or not 0 < pub.st_size <= 4096
            or public.read_text(encoding="ascii").rstrip("\r\n") != json.load(sys.stdin)["plugins"]["updater"]["pubkey"]):
        sys.exit(1)
except (OSError, ValueError, KeyError, TypeError):
    sys.exit(1)
' "$key" || fail 'Check the private file owner, mode 0600 and matching .pub file'
}

check_source
run "$python" -B scripts/release.py check
version=$(run git cat-file blob "$commit:package.json" | run "$python" -IB -c 'import json, sys; print(json.load(sys.stdin)["version"])')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Expected a stable application version'
run "$python" -B scripts/release.py preflight "$commit" --tag "v$version"
check_key

work=$(run mktemp -d /private/tmp/nai-macos.XXXXXXXXXX)
mounted=0
cleanup() {
  if (( mounted )); then run hdiutil detach "$work/mount" || return 1; fi
  run /bin/rm -rf "$work"
}
trap cleanup EXIT
run mkdir "$work/source" "$work/extracted" "$work/mount" "$work/signer"
run git archive --format=tar "$commit" | run /usr/bin/tar -xf - -C "$work/source"
install_locked() {
  run pnpm install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --package-import-method=copy
  [[ $(run node node_modules/@tauri-apps/cli/tauri.js --version) == 'tauri-cli 2.13.1' ]] ||
    fail 'Unexpected Tauri CLI version'
}
printf 'Testing and building NAI Local Studio %s at %s\n' "$version" "$commit"
(
  cd "$work/source"
  install_locked
  run "$python" -B scripts/test_release.py
  run pnpm test
  run pnpm build
  manifest=src-tauri/Cargo.toml
  run cargo fmt --manifest-path "$manifest" --check
  run cargo clippy --manifest-path "$manifest" --locked --offline --all-targets -- -D warnings
  run cargo test --manifest-path "$manifest" --locked --offline
  run cargo test --manifest-path "$manifest" --locked --offline --lib \
    high_entropy_xy_sheet_fits_archive_and_can_be_previewed_and_reindexed -- --ignored | run tee "$work/stress.log"
  run grep -Eq 'test result: ok\. 1 passed; 0 failed' "$work/stress.log" || fail 'XY stress test did not pass'
  run pnpm tauri build --ci --bundles app,dmg --config '{"bundle":{"createUpdaterArtifacts":false}}' -- --locked
)

bundle="$work/source/src-tauri/target/release/bundle"
app='NAI Local Studio.app'
dmg="$bundle/dmg/NAI Local Studio_${version}_aarch64.dmg"
archive="$bundle/macos/$app.tar.gz"
[[ -d "$bundle/macos/$app" && ! -L "$bundle/macos/$app" && ! -e "$archive" && ! -L "$archive" ]] ||
  fail 'Expected a fresh application bundle'
run /bin/bash scripts/verify-macos-dmg.sh "$dmg"
run /usr/bin/tar -czf "$archive" -C "$bundle/macos" "$app"
run /usr/bin/tar -xzf "$archive" -C "$work/extracted"
run codesign --verify --deep --strict "$work/extracted/$app"
run hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$work/mount" "$dmg"
mounted=1
run diff -qr "$work/mount/$app" "$work/extracted/$app" || fail 'Updater app and DMG differ'
run hdiutil detach "$work/mount"
mounted=0

# Install a separate CLI from the exact committed lock after running the build.
# It never executes project lifecycle hooks or uses the tested node_modules.
run git archive --format=tar "$commit" package.json pnpm-lock.yaml | run /usr/bin/tar -xf - -C "$work/signer"
(cd "$work/signer" && install_locked)
check_source
check_key
[[ -f "$archive" && -s "$archive" && ! -L "$archive" && ! -e "$archive.sig" && ! -L "$archive.sig" ]] ||
  fail 'Unexpected or previously signed updater archive'
(
  cd "$work/signer" || exit 1
  # Use a pipe, not an environment assignment on env(1)'s command line.
  printf '%s\0' "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD-}" |
    /usr/bin/env -i PATH="$PATH" /bin/bash -euc '
      IFS= read -r -d "" TAURI_SIGNING_PRIVATE_KEY_PASSWORD
      export TAURI_SIGNING_PRIVATE_KEY_PASSWORD
      export TAURI_SIGNING_PRIVATE_KEY_PATH="$1"
      exec node node_modules/@tauri-apps/cli/tauri.js signer sign --app-version "$2" "$3" </dev/null
    ' signer "$key" "$version" "$archive"
) >/dev/null 2>&1 || fail 'Updater signing failed'
check_source
run "$python" -B scripts/release.py stage-local-macos "$commit" "$bundle" "$destination"
