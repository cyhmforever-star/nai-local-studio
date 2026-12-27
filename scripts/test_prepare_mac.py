"""Offline local packaging tests. Only the system shell and tar operate on actual files."""

import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform == "darwin" and platform.machine() == "arm64", "Apple Silicon packaging")
class PrepareLocalMacTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="nai local & spaces ")
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.repo = self.base / "fixture repo"
        self.out = self.base / "new assets"
        self.key = self.base / "test signing.key"
        self.public = Path(str(self.key) + ".pub")
        self.key.write_text("fixture only", encoding="ascii")
        self.key.chmod(0o600)
        self.public.write_text("fixture-public\n", encoding="ascii")
        self.script = self.repo / "scripts/prepare-local-macos.sh"
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(Path(__file__).with_name(self.script.name), self.script)
        (self.repo / "package.json").write_text('{"version":"1.2.3"}')
        (self.repo / "pnpm-lock.yaml").touch()
        (self.repo / "untracked").touch()
        (self.repo / "scripts/test_release.py").write_text(
            'from pathlib import Path\nassert Path.cwd().name == "source" and not Path("untracked").exists()\n')
        (self.repo / "scripts/verify-macos-dmg.sh").write_text('[[ -s "$1" ]] || exit 97\n')
        (self.repo / "scripts/release.py").write_text('''
import sys
from pathlib import Path
assert Path.cwd().name == "fixture repo"
task, *args = sys.argv[1:]
if task == "stage-local-macos":
    commit, bundle, destination = args
    assert commit == "1" * 40
    assert (Path(bundle) / "macos/NAI Local Studio.app.tar.gz.sig").read_text().strip() == "signed"
    Path(destination).mkdir()
    (Path(destination) / "receipt.json").write_text(commit)
else:
    assert task in ("check", "preflight")
''')
        (self.base / "bin").mkdir()
        for name in ("git", "pnpm", "cargo", "codesign", "hdiutil", "node"):
            tool = self.base / "bin" / name
            tool.write_bytes(TOOL.encode("ascii"))
            tool.chmod(0o755)

    def invoke(self, success=False, password=""):
        env = {"HOME": str(self.base), "PATH": str(self.base / "bin") + ":/usr/bin:/bin",
               "PYTHON": sys.executable, "NODE_OPTIONS": "--invalid", "GH_TOKEN": "hidden",
               "TAURI_SIGNING_PRIVATE_KEY": "hidden", "TAURI_SIGNING_PRIVATE_KEY_PATH": "hidden",
               "APPLE_SIGNING_IDENTITY": "hidden", "CARGO_TARGET_DIR": "hidden"}
        if password:
            env["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = password
        run = subprocess.run(["/bin/bash", self.script, self.out, self.key], cwd=self.repo,
                             env=env, text=True, capture_output=True, timeout=30)
        output = run.stdout + run.stderr
        self.assertNotIn("signer output", output)
        self.assertNotIn("hidden", output)
        self.assertNotIn(str(self.key), output)
        self.assertEqual(run.returncode == 0, success, output)
        return output

    def test_isolated_committed_build_and_version_bound_signing(self):
        for password in ("", "hidden\npass with $ spaces"):
            with self.subTest(password_set=bool(password)):
                (self.base / "expected").write_text(password)
                self.invoke(True, password)
                self.assertEqual((self.out / "receipt.json").read_text(), "1" * 40)
                self.assertEqual((self.base / "calls").read_text().splitlines(),
                                 ["install", "test", "build", "fmt", "clippy", "test", "stress",
                                  "tauri", "codesign", "attach", "detach", "install", "sign"])
                shutil.rmtree(self.out)
                (self.base / "calls").unlink()

    def test_existing_destination_unsafe_key_and_untrusted_source_block_build(self):
        self.out.mkdir()
        self.invoke()
        self.out.rmdir()
        self.key.chmod(0o644)
        self.invoke()
        self.key.chmod(0o600)
        self.key.rename(self.base / "original")
        self.key.symlink_to(self.base / "original")
        self.invoke()
        self.key.unlink()
        (self.base / "original").rename(self.key)
        self.public.write_text("different")
        self.invoke()
        self.public.write_text("fixture-public")
        for marker in ("dirty", "fork", "diverged"):
            (self.base / marker).touch()
            self.invoke()
            (self.base / marker).unlink()
        self.assertFalse((self.base / "calls").exists())
        self.assertFalse(self.out.exists())

    def test_missing_stress_test_dmg_drift_or_moved_head_never_signs(self):
        for marker in ("no-stress", "mismatch", "move"):
            with self.subTest(marker=marker):
                (self.base / marker).touch()
                self.invoke()
                self.assertNotIn("sign", (self.base / "calls").read_text().splitlines())
                self.assertFalse(self.out.exists())
                (self.base / marker).unlink()
                (self.base / "calls").unlink()

    def test_signing_failure_is_redacted_and_cannot_stage(self):
        (self.base / "expected").touch()
        (self.base / "fail").touch()
        self.assertIn("Updater signing failed", self.invoke())
        self.assertEqual((self.base / "calls").read_text().splitlines()[-1], "sign")
        self.assertFalse(self.out.exists())


TOOL = r'''#!/bin/bash
set -eu
base=${0%/bin/*}
name=${0##*/}
log() { echo "$1" >> "$base/calls"; }
[[ -z "${NODE_OPTIONS-}${GH_TOKEN-}${APPLE_SIGNING_IDENTITY-}${CARGO_TARGET_DIR-}${TAURI_SIGNING_PRIVATE_KEY-}" ]] || exit 91
if [[ $name != node || $2 != signer ]]; then
  [[ -z "${TAURI_SIGNING_PRIVATE_KEY_PATH-}${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+x}" ]] || exit 91
fi
case "$name" in
  git)
    case "$1" in
      rev-parse)
        if [[ $2 == --show-toplevel ]]; then pwd -P
        elif [[ -f "$base/move" && -f "$base/calls" ]]; then printf '%040d\n' 2
        else printf '1%.0s' {1..40}; echo; fi ;;
      -c) if [[ -f "$base/dirty" ]]; then echo ' M package.json'; fi ;;
      remote) if [[ -f "$base/fork" ]]; then echo fork; else echo https://github.com/cyhmforever-star/nai-local-studio.git; fi ;;
      merge-base) [[ ! -f "$base/diverged" ]] || exit 92 ;;
      show) echo 'release(local-macos): fixture' ;;
      cat-file)
        if [[ $3 == *:package.json ]]; then cat package.json
        else echo '{"plugins":{"updater":{"pubkey":"fixture-public"}}}'; fi ;;
      archive)
        [[ $3 == $(printf '1%.0s' {1..40}) ]] || exit 92
        if [[ $# == 3 ]]; then tar -cf - scripts package.json pnpm-lock.yaml
        else tar -cf - package.json pnpm-lock.yaml; fi ;;
      *) exit 90 ;;
    esac ;;
  pnpm)
    log "$1"
    [[ $npm_config_offline == true ]] || exit 93
    if [[ $1 == install ]]; then
      [[ $* == *"install --offline --frozen-lockfile --ignore-scripts"* ]] || exit 93
    elif [[ $1 == tauri ]]; then
      [[ $* == *'build --ci'* && $* == *'"createUpdaterArtifacts":false'* && $* == *'--locked' ]] || exit 93
      bundle=src-tauri/target/release/bundle
      mkdir -p "$bundle/dmg" "$bundle/macos/NAI Local Studio.app"
      echo dmg > "$bundle/dmg/NAI Local Studio_1.2.3_aarch64.dmg"
      echo fixture > "$bundle/macos/NAI Local Studio.app/file"
    fi ;;
  cargo)
    [[ $CARGO_NET_OFFLINE == true ]] || exit 94
    if [[ $* == *--ignored* ]]; then
      log stress
      if [[ ! -f "$base/no-stress" ]]; then echo 'test result: ok. 1 passed; 0 failed'; fi
    else log "$1"; fi ;;
  codesign) [[ $* == '--verify --deep --strict '* && -s "$4/file" ]] || exit 95; log codesign ;;
  hdiutil)
    log "$1"
    if [[ $1 == attach ]]; then
      mkdir "$6/NAI Local Studio.app"
      if [[ ! -f "$base/mismatch" ]]; then echo fixture > "$6/NAI Local Studio.app/file"; fi
    fi ;;
  node)
    if [[ $2 == --version ]]; then echo 'tauri-cli 2.13.1'; exit; fi
    [[ $PWD == */signer && ! -e scripts && $1 == node_modules/@tauri-apps/cli/tauri.js ]] || exit 96
    [[ $# == 6 && $2 == signer && $3 == sign && $4 == --app-version && $5 == 1.2.3 && $6 == */macos/'NAI Local Studio.app.tar.gz' ]] || exit 96
    [[ $TAURI_SIGNING_PRIVATE_KEY_PATH == "$base/test signing.key" && ${TAURI_SIGNING_PRIVATE_KEY_PASSWORD} == "$(cat "$base/expected")" ]] || exit 96
    log sign
    echo 'signer output'; echo 'signer output' >&2
    [[ ! -f "$base/fail" ]] || exit 97
    echo signed > "$6.sig" ;;
esac
'''


class VerifyMacDmgTests(unittest.TestCase):
    def test_each_dmg_check_rejects_invalid_app_and_always_detaches(self):
        # Run on stock macOS Bash and Git Bash. No disk image is really mounted.
        bash = shutil.which("bash")
        if os.name == "nt":
            bash = next(str(p / "bin/bash.exe") for p in Path(shutil.which("git")).parents
                        if (p / "bin/bash.exe").is_file())
        with tempfile.TemporaryDirectory(prefix="nai dmg ") as tmp:
            root = Path(tmp)
            (root / "scripts").mkdir()
            (root / "bin").mkdir()
            (root / "arm64.dmg").touch()
            script = Path(__file__).with_name("verify-macos-dmg.sh")
            shutil.copyfile(script, root / "scripts" / script.name)
            for name in ("node", "plutil", "hdiutil", "lipo", "codesign"):
                tool = root / "bin" / name
                tool.write_bytes(DMG_TOOL.encode("ascii"))
                tool.chmod(0o755)
            run = subprocess.run([bash, "--noprofile", "--norc", "-c", r'''
set -eu
export PATH="$PWD/bin:$PATH" TMPDIR="$PWD"
for tool in node plutil hdiutil lipo codesign; do
    [[ $(command -v "$tool") -ef "$PWD/bin/$tool" ]] || exit 97
done
for fault in valid missing CFBundleIdentifier CFBundleShortVersionString CFBundleExecutable arch; do
    rm -f detached verified
    if FAULT="$fault" bash scripts/verify-macos-dmg.sh arm64.dmg; then
        [[ $fault == valid && -f verified ]] || exit 98
    else
        [[ $fault != valid && ! -f verified ]] || exit 99
    fi
    [[ -f detached ]] || exit 100
done
'''], cwd=root, capture_output=True, text=True, timeout=60)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


DMG_TOOL = r'''#!/bin/bash
set -eu
case "${0##*/}" in
  node) echo 1.2.3 ;;
  hdiutil)
    case "$1" in
      attach)
        dir="$6/NAI Local Studio.app/Contents/MacOS"
        mkdir -p "$dir"
        if [[ $FAULT != missing ]]; then touch "$dir/nai-desktop-studio"; fi ;;
      detach) rm -rf "$2/NAI Local Studio.app"; touch detached ;;
    esac ;;
  plutil)
    if [[ $1 == -lint ]]; then exit 0; fi
    if [[ $FAULT == "$2" ]]; then echo incorrect; exit 0; fi
    case "$2" in
      CFBundleIdentifier) echo com.cyhm.nai-desktop-studio ;;
      CFBundleShortVersionString) echo 1.2.3 ;;
      CFBundleExecutable) echo nai-desktop-studio ;;
      *) exit 96 ;;
    esac ;;
  lipo) if [[ $FAULT == arch ]]; then echo x86_64; else echo arm64; fi ;;
  codesign) touch verified ;;
esac
'''

if __name__ == "__main__":
    unittest.main()
