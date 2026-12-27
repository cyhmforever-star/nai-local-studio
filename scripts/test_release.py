#!/usr/bin/env python3
"""Offline regressions: temporary Git repositories and mock GitHub API responses."""

import base64
from contextlib import chdir
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import release
from test_local_workflows import LocalWorkflowTests
from test_prepare_mac import PrepareLocalMacTests, VerifyMacDmgTests
from test_windows_artifact import WindowsArtifactTests

SCRIPTS = Path(__file__).resolve().parent
OFFICIAL = "cyhmforever-star/nai-local-studio"
ORIGIN = f"https://github.com/{OFFICIAL}.git"
NOTES = "### 安装\n\n本版增加签名更新。"
CHANGELOG = f"# 更新\n\n## 0.3.0 · 2026-12-26\n\n{NOTES}\n\n## 0.2.0 · 2026-12-25\n\n旧版说明\n"
GIT = shutil.which("git")
BASH = shutil.which("bash")
if os.name == "nt" and GIT:
    # Do not accidentally use the WSL launcher instead of Git Bash on Windows.
    BASH = next((str(p / "bin/bash.exe") for p in Path(GIT).parents if (p / "bin/bash.exe").is_file()), BASH)


class GitPreflightTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="nai-release-check-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "repo with spaces"
        self.repo.mkdir()
        self.log = self.root / "commands.log"
        home = self.root / "home"
        home.mkdir()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GH_", "GITHUB_", "TAURI_SIGNING_"))}
        self.env.update(HOME=str(home), XDG_CONFIG_HOME=str(home), GIT_CONFIG_NOSYSTEM="1",
                        GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="none",
                        GIT_AUTHOR_NAME="CI", GIT_AUTHOR_EMAIL="ci@example.invalid",
                        GIT_COMMITTER_NAME="CI", GIT_COMMITTER_EMAIL="ci@example.invalid",
                        GIT_OPTIONAL_LOCKS="0", PYTHON=Path(sys.executable).as_posix())
        self.git("init", "-q", "-b", "main")
        (self.repo / "scripts").mkdir()
        for script in ("publish-github.sh", "release.py", "verify-updater.mjs", "test_release.py"):
            shutil.copy2(SCRIPTS / script, self.repo / "scripts" / script)
        self.write("package.json", '{"name":"nai-desktop-studio","version":"0.3.0"}\n')
        self.write("src-tauri/Cargo.toml", '[package]\nname = "nai-desktop-studio"\nversion = "0.3.0"\n'
                   '[dependencies.example]\nversion = "9.9.9"\n')
        self.write("src-tauri/Cargo.lock", 'version = 4\n[[package]]\nname = "nai-desktop-studio"\nversion = "0.3.0"\n'
                   '[[package]]\nname = "nai-desktop-studio"\nversion = "1.0.0"\nsource = "registry+https://example.invalid"\n')
        self.config = json.loads((SCRIPTS.parent / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
        self.config["version"] = "0.3.0"
        self.write("src-tauri/tauri.conf.json", json.dumps(self.config))
        self.write("CHANGELOG.md", CHANGELOG)
        self.git("add", "--", "package.json", "src-tauri", "scripts", "CHANGELOG.md")
        self.git("commit", "-qm", "v0.3.0 fixture")
        self.sha = self.git("rev-parse", "HEAD").strip()

        bin_dir = self.root / "bin"
        self.raw = "a" * 40
        self.checks = ci_responses(self.sha, "2020-01-01T00:00:01Z")
        self.shim_env = {**self.env, "GIT_SHIM_REAL": Path(GIT).as_posix(), "GIT_SHIM_LOG": self.log.as_posix(),
                         "GIT_SHIM_ORIGIN": ORIGIN, "TEST_PYTHON": self.env["PYTHON"], "PYTHON": "python-shim"}
        # Real Git objects in the temporary repo. Only the disposable bare fixture can receive a push.
        self.shim(bin_dir, "git", r'''
case "$1" in
  push)
    echo "$*" >> "$GIT_SHIM_LOG"
    if [[ -n ${GIT_SHIM_BARE:-} ]]; then
      GIT_ALLOW_PROTOCOL=file exec "$GIT_SHIM_REAL" -c "url.$GIT_SHIM_BARE.insteadOf=$GIT_SHIM_ORIGIN" "$@"
    fi
    exit 0 ;;
  ls-remote) echo ls-remote >> "$GIT_SHIM_LOG"; printf '%s' "${GIT_SHIM_REMOTE:-}"; exit "${PROBE_EXIT:-0}" ;;
  tag) echo tag >> "$GIT_SHIM_LOG" ;;
esac
exec "$GIT_SHIM_REAL" "$@"
''')
        self.shim(bin_dir, "gh", r'''
echo "gh $*" >> "$GIT_SHIM_LOG"
case "$1" in auth|workflow) exit "${AUTH_EXIT:-0}" ;; *) exit 99 ;; esac
''')
        # Native Windows Python could bypass a Bash gh shim. Run the real pretag with an offline API.
        self.shim(bin_dir, "python-shim", r'''
if [[ "$3" == pretag ]]; then
  echo "pretag $4 $5" >> "$GIT_SHIM_LOG"
  if [[ -n ${SWAP_TAG:-} ]]; then "$GIT_SHIM_REAL" update-ref "refs/tags/$5" "$SWAP_TAG" || exit 98; fi
  exec "$TEST_PYTHON" -B -c '
import json, os, sys
sys.path.insert(0, "scripts")
import release
replies = iter(json.loads(os.environ["PRETAG_REPLIES"]))
release.api = lambda *args: next(replies)
try:
    release.main()
except release.ReleaseError as error:
    sys.exit(str(error))
' "${@:3}"
fi
exec "$TEST_PYTHON" "$@"
''')

    @staticmethod
    def shim(directory, name, code):
        directory.mkdir(exist_ok=True)
        path = directory / name
        path.write_bytes(("#!/bin/bash\n" + code).encode("ascii"))
        path.chmod(0o755)

    def git(self, *args):
        return subprocess.check_output([GIT, *args], cwd=self.repo, env=self.env, text=True)

    def write(self, relative_path, data):
        path = self.repo / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data.encode("utf-8"))

    def commands(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def script(self, *options, expected=0):
        # Git for Windows prepends its own binaries at Bash startup. Install and
        # verify the shims inside that shell before any release command can run.
        launch = '''
            bin=$(cd ../bin && pwd -P) || exit 97
            export PATH="$bin:$PATH"
            for tool in git gh python-shim; do [[ $(command -v "$tool") -ef "$bin/$tool" ]] || exit 97; done
            source "$0"
        '''
        command = [BASH, "--noprofile", "--norc", "-c", launch, "scripts/publish-github.sh", *options]
        self.shim_env["PRETAG_REPLIES"] = json.dumps([[[]], *self.checks])
        result = subprocess.run(command, cwd=self.repo, env=self.shim_env, text=True, capture_output=True)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, output)
        return output

    def other_commit(self):
        self.git("commit", "--allow-empty", "-qm", "other commit")
        return self.git("rev-parse", "HEAD").strip()

    def snapshot(self):
        return (self.git("show-ref"), (self.repo / ".git/config").read_bytes(),
                (self.repo / ".git/index").read_bytes(), (self.repo / ".git/index").stat().st_mtime_ns)

    def test_dry_run_without_origin_or_gh(self):
        before = self.snapshot()
        output = self.script("--dry-run", "--tag", "v0.3.0", "--trigger-release")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])
        self.assertIn(f"{self.sha}^{{commit}}:refs/heads/main", output.replace("\\", ""))
        self.assertIn("gh workflow run", output)
        self.assertIn("Remote tag not queried", output)

    def test_dry_run_ignores_network_remote(self):
        self.git("remote", "add", "origin", "https://synthetic:private@example.invalid/test.git")
        self.shim_env["GIT_ALLOW_PROTOCOL"] = "none"
        before = self.snapshot()
        output = self.script("-n", "--tag", "v0.3.0")
        self.assertNotIn("synthetic:private", output)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])

    def test_target_branch_is_not_the_checked_out_branch(self):
        self.git("switch", "-qc", "other")
        self.write("package.json", '{"version":"0.4.0"}\n')
        self.git("commit", "-qam", "different version in checked out branch")
        output = self.script("-n", "--tag", "v0.3.0")
        self.assertIn(f"{self.sha}^{{commit}}:refs/heads/main", output.replace("\\", ""))
        self.assertIn("require main", self.script("-n", "--branch", "other", "--tag", "v0.3.0", expected=1))

    def test_uncommitted_edit_cannot_satisfy_version(self):
        self.write("package.json", '{"version":"0.1.0"}\n')
        self.git("commit", "-qam", "stale committed package version")
        self.write("package.json", '{"version":"0.3.0"}\n')
        self.assertIn("Version mismatch", self.script("-n", "--allow-dirty", "--tag", "v0.3.0", expected=1))
        self.assertEqual(self.commands(), [])

    def test_each_committed_manifest_mismatch_is_rejected_before_remote_check(self):
        self.git("remote", "add", "origin", "https://example.invalid/nai.git")
        for name in release.MANIFESTS:
            with self.subTest(name=name):
                self.git("reset", "--hard", self.sha)
                path = self.repo / name
                self.write(name, path.read_text().replace("0.3.0", "0.1.0", 1))
                self.git("commit", "-qam", "stale version")
                self.assertIn(name, self.script("--tag", "v0.3.0", expected=1))
        self.assertEqual(self.commands(), [])

    def test_strict_tag_syntax_and_windows_limits(self):
        for tag in ("0.3.0", "v0.2", "v0.3.0-rc.1", "v0.3.0+123", "v00.3.0", "v0.256.0", "v0.2.65536"):
            with self.subTest(tag=tag):
                self.script("-n", "--tag", tag, expected=1)
        self.assertEqual(self.commands(), [])

    def test_local_annotated_matching(self):
        self.git("tag", "-am", "safe retry", "v0.3.0")
        before = self.snapshot()
        output = self.script("-n", "--tag", "v0.3.0")
        self.assertNotIn("git tag", output)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])

    def test_existing_tag_scans_raw_signature_despite_replace_and_rejects_nested_secret(self):
        marker = "-----BEGIN " + "PRIVATE KEY-----"
        self.git("tag", "-am", "safe", "v0.3.0")
        replacement = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        self.git("tag", "-fam", "release\n\n-----BEGIN PGP SIGNATURE-----\n" + marker, "v0.3.0")
        self.git("replace", "refs/tags/v0.3.0", replacement)
        for options in (("-n",), ()):
            output = self.script(*options, "--tag", "v0.3.0", expected=1)
            self.assertIn("signing secret detected in the release tag", output)
            self.assertNotIn(marker, output)
        self.git("tag", "-am", marker, "inner")
        self.git("-c", "advice.nestedTag=false", "tag", "-fam", "safe outer", "v0.3.0", "inner")
        output = self.script("--tag", "v0.3.0", expected=1)
        self.assertIn("point directly", output)
        self.assertNotIn(marker, output)
        self.assertEqual(self.commands(), [])

    def test_local_tag_requires_its_own_name_and_valid_tagger_date(self):
        for name, stamp in (("other", "1600000000 +0000"), ("v0.3.0", ""), ("v0.3.0", "bogus +0000"),
                            ("v0.3.0", "1600000000 +9960"), ("v0.3.0", "999999999999 +0000")):
            raw = f"object {self.sha}\ntype commit\ntag {name}\ntagger CI <ci@example.invalid> {stamp}\n\nrelease\n"
            oid = subprocess.check_output([GIT, "hash-object", "-w", "-t", "tag", "--literally", "--stdin"],
                                          cwd=self.repo, env=self.env, input=raw.encode()).decode().strip()
            self.git("update-ref", "refs/tags/v0.3.0", oid)
            output = self.script("-n", "--tag", "v0.3.0", expected=1)
            self.assertIn("expected name" if name == "other" else "tagger", output)
        self.assertEqual(self.commands(), [])

    def test_conflicting_local_lightweight_and_annotated_tags(self):
        other = self.other_commit()
        for args, message in ((["v0.3.0", self.sha], "annotated"), (["v0.3.0"], "annotated"),
                              (["-am", "wrong", "v0.3.0", self.sha], "point directly")):
            with self.subTest(args=args):
                self.git("tag", "-f", *args)
                self.assertIn(message, self.script("--tag", "v0.3.0", expected=1))
                self.assertEqual(self.git("rev-parse", "HEAD").strip(), other)
        self.assertEqual(self.commands(), [])

    def test_conflicting_remote_peeled_or_lightweight_tag_prevents_any_push(self):
        other = self.other_commit()
        self.git("remote", "add", "origin", "https://example.invalid/fetch.git")
        self.git("remote", "set-url", "--push", "origin", ORIGIN)
        # A correct local tag must not mask a conflicting tag at the push destination.
        self.git("tag", "-am", "ok", "v0.3.0", other)
        for listing in (f"{self.sha}\trefs/tags/v0.3.0", f"{other}\trefs/tags/v0.3.0",
                        f"{self.raw}\trefs/tags/v0.3.0\n{self.sha}\trefs/tags/v0.3.0^{{}}"):
            with self.subTest(listing=listing):
                self.shim_env["GIT_SHIM_REMOTE"] = listing
                self.assertIn("Remote release tag is not", self.script("--tag", "v0.3.0", expected=1))
        self.assertEqual(self.commands(), ["ls-remote"] * 3)

    def test_matching_annotated_remote_tag_is_not_recreated_or_pushed(self):
        self.git("remote", "add", "origin", ORIGIN)
        self.shim_env["GIT_SHIM_REMOTE"] = f"{self.raw}\trefs/tags/v0.3.0\n{self.sha}\trefs/tags/v0.3.0^{{}}"
        self.assertIn("leaving it unchanged", self.script("--tag", "v0.3.0"))
        probe, push = self.commands()
        self.assertEqual(probe, "ls-remote")
        self.assertNotIn("refs/tags/", push)
        self.assertIn("--no-follow-tags", push)

    def test_unreachable_remote_fails_closed(self):
        self.git("remote", "add", "origin", ORIGIN)
        self.shim_env["PROBE_EXIT"] = "1"
        self.assertIn("Could not verify remote", self.script("--tag", "v0.3.0", expected=1))
        self.assertEqual(self.commands(), ["ls-remote"])

    def bare_origin(self):
        self.git("remote", "add", "origin", ORIGIN)
        self.git("init", "--bare", "-q", "../remote.git")
        self.shim_env["GIT_SHIM_BARE"] = "../remote.git"

    def test_new_release_pushes_main_then_one_pinned_atomic_tag(self):
        self.bare_origin()
        self.script()
        self.assertEqual(self.git("--git-dir=../remote.git", "rev-parse", "refs/heads/main").strip(), self.sha)
        self.assertFalse(self.git("--git-dir=../remote.git", "tag"))
        self.script("--tag", "v0.3.0")
        oid = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        self.assertEqual(self.git("--git-dir=../remote.git", "rev-parse", "refs/tags/v0.3.0").strip(), oid)
        main, probe, auth, gate, tag, push = self.commands()
        self.assertNotIn("refs/tags/", main)
        self.assertEqual((probe, auth, gate, tag), ("ls-remote", "gh auth status --hostname github.com",
                                                  f"pretag {self.sha} v0.3.0", "tag"))
        self.assertIn("push --atomic --no-force --no-follow-tags", push)
        self.assertIn(f"{ORIGIN} {self.sha}^{{commit}}:refs/heads/main {oid}^{{tag}}:refs/tags/v0.3.0", push)

    def test_new_tag_scans_actual_tagger_before_push(self):
        self.bare_origin()
        secret = "pst-" + "tagger" * 7
        self.shim_env["GIT_COMMITTER_NAME"] = secret
        output = self.script("--tag", "v0.3.0", expected=1)
        self.assertIn("release tag (pst-<REDACTED>)", output)
        self.assertNotIn(secret, output)
        self.assertEqual(self.commands()[-1], "tag")
        self.assertFalse(self.git("--git-dir=../remote.git", "tag"))

    def test_existing_tag_must_follow_both_jobs_and_match_preflight_oid(self):
        self.bare_origin()
        self.checks[-1]["jobs"][0]["completed_at"] = "2020-01-01T00:00:05Z"
        for second in (4, 5):
            self.env["GIT_COMMITTER_DATE"] = f"2020-01-01T00:00:0{second}Z"
            self.git("tag", "-fam", "early", "v0.3.0")
            self.assertIn("before the local tagger date", self.script("--tag", "v0.3.0", expected=1))
        self.env["GIT_COMMITTER_DATE"] = "2020-01-01T00:00:06Z"
        self.git("tag", "-fam", "other", "v0.3.0")
        self.shim_env["SWAP_TAG"] = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        self.git("tag", "-fam", "original", "v0.3.0")
        self.assertIn("changed during preflight", self.script("--tag", "v0.3.0", expected=1))
        self.assertFalse(any(line.startswith("push") for line in self.commands()))
        self.assertFalse(self.git("--git-dir=../remote.git", "tag"))

    def test_safe_retry_pushes_only_scanned_objects_despite_hex_refs_and_pre_push_hook(self):
        self.bare_origin()
        other = self.other_commit()
        self.git("reset", "--hard", self.sha)
        self.git("branch", self.sha, other)
        self.git("tag", "-am", "safe retry", "v0.3.0")
        oid = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        self.git("tag", "-am", "pst-" + "unsafe" * 6, oid)
        bad = self.git("rev-parse", f"refs/tags/{oid}").strip()
        self.shim(self.repo / ".git/hooks", "pre-push", f'"$GIT_SHIM_REAL" update-ref refs/tags/v0.3.0 {bad}\n')
        self.script("--tag", "v0.3.0")
        self.assertNotIn("tag", self.commands())
        self.assertEqual(self.git("rev-parse", "refs/tags/v0.3.0").strip(), bad)
        self.assertEqual(self.git("--git-dir=../remote.git", "rev-parse", "refs/tags/v0.3.0").strip(), oid)
        self.assertEqual(self.git("--git-dir=../remote.git", "rev-parse", "refs/heads/main").strip(), self.sha)

    def test_dirty_tree_requires_opt_in(self):
        self.write("package.json", '{"version":"0.3.0"}\n')
        self.assertIn("Tracked uncommitted changes", self.script("-n", "--tag", "v0.3.0", expected=1))
        self.script("-n", "--tag", "v0.3.0", "--allow-dirty")

    def test_recursive_sensitive_path_guard_checks_index_and_target(self):
        for path in ("nested/.env.local", "nested/HANDOFF.md", "nested/归档.sqlite", "nested/signing.KEY.bak",
                     "nested/identity.P12", "nested/.tauri/anything",
                     "nested/studio.sqlite.archive-recovery/item/0.png"):
            with self.subTest(path=path):
                self.write(path, "fixture\n")
                self.git("add", "--", path)
                self.assertIn("tracked in the index", self.script("-n", "--allow-dirty", expected=1))
                self.git("reset", "--", path)
        self.git("add", "--", "nested/.env.local")
        self.git("commit", "-qm", "sensitive file fixture")
        self.git("branch", "unsafe")
        self.git("reset", "--hard", self.sha)
        self.assertIn("tracked in the target commit", self.script("-n", "--branch", "unsafe", expected=1))

    def test_signing_secret_guard_in_test_folders(self):
        marker = "untrusted comment: " + "minisign encrypted secret key\nnot-a-real-key"
        path = "src/__tests__/notes.txt"
        for text in (marker, base64.b64encode(marker.encode()).decode(), "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
                     "TAURI_SIGNING_PRIVATE_KEY" + "=fake-marker-only"):
            self.write(path, text)
            self.git("add", "--", path)
            output = self.script("-n", "--allow-dirty", expected=1)
            self.assertIn("signing secret", output)
            self.assertNotIn(text, output)

    def test_deleted_secrets_block_dry_run_and_push_before_remote_access(self):
        self.git("remote", "add", "origin", ORIGIN)
        for path, secret in (("nested/identity.priv", "synthetic file"),
                             ("notes.txt", "pst-" + "stub" * 10),
                             ("src/__tests__/binary.dat", "\0-----BEGIN " + "PRIVATE KEY-----")):
            with self.subTest(path=path):
                self.git("reset", "--hard", self.sha)
                self.write(path, secret)
                self.git("add", "--", path)
                self.git("commit", "-qm", "intermediate fixture")
                self.git("rm", "-q", path)
                self.git("commit", "-qm", "clean tip")
                for options in (("--dry-run", "--tag", "v0.3.0"), ()):
                    output = self.script(*options, expected=1)
                    self.assertIn("commit history", output)
                    self.assertNotIn(secret.lstrip("\0"), output)
                    self.assertNotIn(path, output)
        self.assertEqual(self.commands(), [])

    def test_merge_cannot_hide_a_secret_on_the_second_parent(self):
        self.git("remote", "add", "origin", ORIGIN)
        self.git("switch", "-qc", "side")
        secret = "pst-" + "merge" * 8
        self.write("discarded.txt", secret)
        self.git("add", "--", "discarded.txt")
        self.git("commit", "-qm", "side branch fixture")
        self.git("switch", "-q", "main")
        # An unrelated branch must not taint the target. Then merge without taking its tree.
        self.script("--dry-run")
        self.other_commit()
        self.git("merge", "-q", "-s", "ours", "-m", "merge discarded tree", "side")
        self.git("switch", "-q", "--detach", self.sha)
        output = self.script("--tag", "v0.3.0", expected=1)
        self.assertIn("commit history", output)
        self.assertNotIn(secret, output)
        self.assertEqual(self.commands(), [])

    def test_history_scans_names_symlink_text_and_nonfixture_tokens_in_tests(self):
        secret = "pst-" + "accident" * 5
        self.write("scratch.txt", secret)
        oid = self.git("hash-object", "-w", "scratch.txt").strip()
        for path in (secret + ".txt", "link", "src-tauri/tests/accident.rs"):
            with self.subTest(kind=path == "link"):
                self.git("reset", "--hard", self.sha)
                if path == "link":
                    # Build a symlink blob without requiring symlink privileges on Windows.
                    self.git("update-index", "--add", "--cacheinfo", "120000", oid, path)
                else:
                    self.write(path, secret if path.endswith(".rs") else "ordinary")
                    self.git("add", "--", path)
                self.git("commit", "-qm", "fixture")
                self.git("rm", "-q", "--cached", path)
                self.git("commit", "-qm", "clean tip")
                output = self.script("-n", expected=1)
                self.assertIn("commit history", output)
                self.assertNotIn(secret, output)

    def test_missing_historical_blob_fails_closed_without_fetching(self):
        self.write("gone.txt", "only in the intermediate snapshot")
        self.git("add", "--", "gone.txt")
        self.git("commit", "-qm", "intermediate snapshot")
        oid = self.git("rev-parse", "HEAD:gone.txt").strip()
        self.git("rm", "-q", "gone.txt")
        self.git("commit", "-qm", "clean tip")
        blob = self.repo / ".git/objects" / oid[:2] / oid[2:]
        blob.chmod(0o600)
        blob.unlink()
        self.assertIn("Incomplete local Git history", self.script("-n", expected=1))
        self.assertEqual(self.commands(), [])

    def test_commit_messages_are_redacted_too(self):
        secret = "pst-" + "message" * 6
        self.git("commit", "--allow-empty", "-qm", "fixture " + secret)
        output = self.script("-n", expected=1)
        self.assertIn("commit message", output)
        self.assertNotIn(secret, output)

    def gate(self, *responses, task="authorize"):
        env = {**self.env, "GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": "refs/tags/v0.3.0",
               "GITHUB_REPOSITORY": OFFICIAL, "GITHUB_SHA": self.sha, "GITHUB_RUN_ID": RUN_ID}
        with chdir(self.repo), patch.dict(os.environ, env, clear=True), patch.object(release, "api", side_effect=responses), \
                patch.object(sys, "argv", ["release.py", task]), patch("builtins.print") as output:
            release.main()
        return output.call_args.args[0]

    def test_shallow_checkout_allows_check_but_not_push_or_signing(self):
        self.write(".git/shallow", self.sha + "\n")
        self.assertIn("non-shallow", self.script("--tag", "v0.3.0", expected=1))
        self.assertEqual(self.commands(), [])
        self.assertIn("Verified v0.3.0", self.gate(task="check"))
        with self.assertRaisesRegex(release.ReleaseError, "non-shallow"):
            self.gate()

    def test_verified_gate_exposes_the_selected_runner_mode_only_on_success(self):
        self.env["GIT_COMMITTER_DATE"] = TAGGED
        self.git("tag", "-am", "release", "v0.3.0")
        oid = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        replies = [[[]], release_run(self.sha), *tag_responses(self.sha, oid)]
        output = self.root / "gate-output"
        self.env["GITHUB_OUTPUT"] = str(output)
        with self.assertRaises(release.ReleaseError):
            self.gate(*replies, *local_ci(self.sha)[:-1], [])
        self.assertFalse(output.exists())
        self.assertEqual(self.gate(*replies, *local_ci(self.sha)), oid)
        self.assertEqual(self.gate(*replies, *ci_responses(self.sha)), oid)
        self.assertEqual(output.read_text().splitlines(), ["local_macos=true", "local_macos=false"])

    def test_local_source_requires_marked_clean_commit_and_native_architecture(self):
        with chdir(self.repo), patch.dict(os.environ, self.env, clear=True), patch.object(sys, "platform", "darwin"), \
                patch.object(release.platform, "machine", return_value="arm64") as machine:
            with self.assertRaisesRegex(release.ReleaseError, "explicitly marked"):
                release.local_source(self.sha)
            self.git("commit", "--allow-empty", "-qm", release.LOCAL_PREFIX + "accept")
            sha = self.git("rev-parse", "HEAD").strip()
            self.assertEqual(release.local_source(sha).version, "0.3.0")
            with self.assertRaises(release.ReleaseError):
                release.local_source(self.sha)
            self.write("package.json", "{}")
            with self.assertRaisesRegex(release.ReleaseError, "clean"):
                release.local_source(sha)
            machine.return_value = "x86_64"
            with self.assertRaisesRegex(release.ReleaseError, "Apple Silicon"):
                release.local_source(sha)

    def test_gate_scans_tag_and_history_and_binds_git_and_api_timestamps(self):
        self.env["GIT_COMMITTER_DATE"] = "2026-12-26T12:03:41+08:00"
        self.git("tag", "-am", "release", "v0.3.0")
        oid = self.git("rev-parse", "refs/tags/v0.3.0").strip()
        ref, annotation = tag_responses(self.sha, oid)
        replies = [[[]], release_run(self.sha), ref, annotation, *ci_responses(self.sha)]
        replies[-1]["jobs"][0]["completed_at"] = "2026-12-26T03:53:04Z"
        self.assertEqual(self.gate(*replies), oid)
        annotation["tagger"]["date"] = CREATED
        with self.assertRaisesRegex(release.ReleaseError, "tagger date"):
            self.gate(*replies)
        self.git("tag", "-fam", "-----BEGIN " + "PRIVATE KEY-----", "v0.3.0")
        with self.assertRaisesRegex(release.ReleaseError, "release tag"):
            self.gate()
        self.write("gone.txt", "pst-" + "history" * 6)
        self.git("add", "--", "gone.txt")
        self.git("commit", "-qm", "temporary file")
        self.git("rm", "-q", "gone.txt")
        self.git("commit", "-qm", "clean tip")
        self.sha = self.git("rev-parse", "HEAD").strip()
        self.git("tag", "-fam", "clean", "v0.3.0")
        with self.assertRaisesRegex(release.ReleaseError, "commit history"):
            self.gate()

    def test_reject_wrong_key_endpoint_policy_and_duplicate_json(self):
        config = json.dumps(self.config)
        key = self.config["plugins"]["updater"]["pubkey"]
        for broken in (config.replace(key, "not-base64"), config.replace(key, key[:-4] + "AAAA"),
                       config.replace("github.com", "example.invalid"), config.replace('"requireSignedVersion": true',
                       '"requireSignedVersion": 1'), config.replace('"createUpdaterArtifacts": true',
                       '"createUpdaterArtifacts": false'), '{"version":"0.3.0",' + config[1:]):
            self.write("src-tauri/tauri.conf.json", broken)
            self.git("commit", "-qam", "invalid config")
            self.script("--tag", "v0.3.0", expected=1)
        self.assertEqual(self.commands(), [])

    def test_missing_current_notes_prevents_release(self):
        self.write("CHANGELOG.md", "## 0.2.0 · 2026-12-25\n旧版说明\n")
        self.git("commit", "-qam", "missing notes")
        self.assertIn("CHANGELOG", self.script("-n", "--tag", "v0.3.0", expected=1))
        self.assertEqual(release.release_notes(CHANGELOG.replace("\n", "\r\n"), "0.3.0"), NOTES)
        for invalid in (CHANGELOG + CHANGELOG, CHANGELOG.replace(NOTES, ""), CHANGELOG.replace("12-26", "02-30")):
            with self.assertRaises((release.ReleaseError, ValueError)):
                release.release_notes(invalid, "0.3.0")

    def test_only_official_origin_and_never_print_credentials(self):
        self.git("remote", "add", "origin", ORIGIN)
        for url in ("https://synthetic:private@github.com/" + OFFICIAL, ORIGIN + "/other", "git@github.com:fork/nai.git",
                    "https://github.com.invalid/" + OFFICIAL, "file:///tmp/other"):
            self.git("remote", "set-url", "--push", "origin", url)
            output = self.script("--tag", "v0.3.0", expected=1)
            self.assertIn("official GitHub", output)
            self.assertNotIn(url, output)
        self.assertEqual(self.commands(), [])

    def test_failed_auth_or_ci_must_not_create_a_local_tag_or_push(self):
        self.git("remote", "add", "origin", ORIGIN)
        self.shim_env.update(AUTH_EXIT="1")
        self.checks[-1]["jobs"][1]["conclusion"] = "failure"
        self.script("--tag", "v0.3.0", expected=1)
        self.shim_env["AUTH_EXIT"] = "0"
        self.script("--tag", "v0.3.0", expected=1)
        self.assertEqual(self.commands(), ["ls-remote", "gh auth status --hostname github.com"] * 2 +
                         [f"pretag {self.sha} v0.3.0"])
        self.assertFalse(self.git("tag"))

    def test_token_guard_redacts_worktree_index_and_target(self):
        token = "pst-" + "A1" * 20
        self.write("notes.txt", "clean\n")
        self.git("add", "--", "notes.txt")
        self.git("commit", "-qm", "clean note")
        self.write("notes.txt", token + "\n")
        for scope in ("worktree", "index", "target commit"):
            if scope == "index":
                self.git("add", "--", "notes.txt")
                self.write("notes.txt", "clean\n")
            if scope == "target commit":
                self.git("commit", "-qm", "token fixture")
                self.git("branch", "unsafe")
                self.git("reset", "--hard", self.sha)
            branch = "unsafe" if scope == "target commit" else "main"
            output = self.script("-n", "--allow-dirty", "--branch", branch, expected=1)
            self.assertIn(f"in the {scope}", output)
            self.assertIn("pst-<REDACTED>", output)
            self.assertNotIn(token, output)


COMMIT = "1" * 40
TAG_OID = "2" * 40
RUN_ID = "9876543210"
COMPLETED = "2026-12-26T03:54:51Z"
TAGGED = "2026-12-26T04:03:41Z"
CREATED = "2026-12-26T04:03:47Z"


def release_run(commit=COMMIT):
    return {"id": int(RUN_ID), "event": "push", "path": ".github/workflows/release.yml", "head_sha": commit,
            "head_repository": {"full_name": OFFICIAL}, "created_at": CREATED, "run_attempt": 2,
            "head_commit": {"timestamp": "2026-12-26T03:16:16Z"},
            "run_started_at": "2026-12-26T05:00:00Z", "updated_at": "2026-12-26T06:00:00Z"}


def ci_responses(commit=COMMIT, completed=COMPLETED):
    run = {"id": 7, "head_sha": commit, "head_branch": "main", "event": "push", "head_repository": {"full_name": OFFICIAL},
           "path": ".github/workflows/ci.yml", "status": "completed", "conclusion": "success"}
    jobs = [{"name": f"Verify ({name})", "status": "completed", "head_sha": commit, "conclusion": "success",
             "completed_at": completed}
            for name in ("macos-15", "windows-2025")]
    return [{"full_name": OFFICIAL, "visibility": "public"}, {"object": {"type": "commit", "sha": commit}},
            {"workflow_runs": [run]}, {"total_count": 2, "jobs": jobs}]


def local_ci(commit=COMMIT, digest="a" * 64):
    repo, main, runs, jobs = ci_responses(commit)
    runs["workflow_runs"][0]["head_commit"] = {"id": commit, "message": release.LOCAL_PREFIX + "test"}
    status = {"state": "success", "context": release.LOCAL_CONTEXT, "creator": {"login": "cyhmforever-star"},
              "description": release.LOCAL_DESCRIPTION + digest, "created_at": "2026-12-26T04:00:00Z"}
    return [repo, main, runs, {"total_count": 1, "jobs": jobs["jobs"][1:]}, [status]]


def tag_responses(commit=COMMIT, oid=TAG_OID):
    return [{"object": {"type": "tag", "sha": oid}}, {"sha": oid, "tag": "v0.3.0", "tagger": {"date": TAGGED},
                                                       "object": {"type": "commit", "sha": commit}}]


def approval_replies():
    return ["[[]]", *map(json.dumps, (release_run(), *tag_responses(), *ci_responses()))]


class PolicyTests(unittest.TestCase):
    def test_local_acceptance_requires_the_latest_owner_status_on_the_exact_sha(self):
        valid = local_ci()
        with patch.object(release, "api", side_effect=valid) as api:
            accepted = release.require_green_main(COMMIT, release.actions_time(TAGGED))
        self.assertEqual(accepted, release.Verification(release.actions_time("2026-12-26T04:00:00Z"), "a" * 64))
        api.assert_called_with(f"commits/{COMMIT}/statuses?per_page=100")
        status, = valid[-1]
        for change in ({"state": "pending"}, {"state": "failure"}, {"creator": {"login": "other"}},
                       {"creator": None}, {"description": release.LOCAL_DESCRIPTION + "f" * 63},
                       {"context": release.LOCAL_CONTEXT.lower()}, {"created_at": TAGGED}, {"created_at": None}):
            with self.subTest(change=change), patch.object(release, "api", side_effect=[
                *valid[:-1], [{**status, **change}, status],
            ]), self.assertRaises(release.ReleaseError):
                release.require_green_main(COMMIT, release.actions_time(TAGGED))
        for invalid in ([], {}, [None], [{"context": "other"}]):
            with patch.object(release, "api", side_effect=[*valid[:-1], invalid]), self.assertRaises(release.ReleaseError):
                release.require_green_main(COMMIT, release.actions_time(TAGGED))

    def test_local_acceptance_cannot_replace_windows_or_change_an_unmarked_workflow(self):
        for fault in ("sha", "prefix", "absent", "failed", "wrong-job", "late", "extra"):
            replies = local_ci()
            run, job = replies[2]["workflow_runs"][0], replies[3]["jobs"][0]
            if fault == "sha":
                run["head_commit"]["id"] = "2" * 40
            elif fault == "prefix":
                run["head_commit"]["message"] = "docs: " + release.LOCAL_PREFIX
            elif fault == "absent":
                del run["head_commit"]
            elif fault == "failed":
                job["conclusion"] = "failure"
            elif fault == "wrong-job":
                job["name"] = "Verify (macos-15)"
            elif fault == "late":
                job["completed_at"] = TAGGED
            else:
                replies[3] = ci_responses()[3]
            with self.subTest(fault=fault), patch.object(release, "api", side_effect=replies), \
                    self.assertRaises(release.ReleaseError):
                release.require_green_main(COMMIT, release.actions_time(TAGGED))

    def test_tag_rerun_cannot_wait_for_late_ci_or_use_untrusted_timestamps(self):
        for field in ("created_at", "tagger", "macos", "windows"):
            late = (TAGGED, CREATED, "2026-12-26T04:03:48Z") if field in ("macos", "windows") else (
                COMPLETED, "2026-12-26T03:54:50Z", "2026-12-26T03:54:51.001Z")
            for value in (None, "2026-02-30T01:00:00Z", "2026-12-26T01:00:00", "invalid", 123, *late):
                run = release_run()
                ref, annotation = tag_responses()
                checks = ci_responses()
                if field == "created_at":
                    run[field] = value
                elif field == "tagger":
                    annotation["tagger"]["date"] = value
                else:
                    checks[-1]["jobs"][0 if field == "macos" else 1]["completed_at"] = value
                replies = ["[[]]", *map(json.dumps, (run, ref, annotation, *checks))]
                with self.subTest(field=field, value=value), patch.dict(os.environ, GITHUB_RUN_ID=RUN_ID), \
                        patch.object(release, "gh", side_effect=replies) as gh, self.assertRaises(release.ReleaseError):
                    release.authorize(COMMIT, "v0.3.0", TAG_OID)
                self.assertEqual(gh.call_args_list[1].args, ("api", f"repos/{OFFICIAL}/actions/runs/{RUN_ID}"))
                self.assertTrue(all(call.args[0] == "api" and "PATCH" not in call.args for call in gh.call_args_list))

    def test_release_run_identity_is_mandatory_and_bound_to_the_tag_commit(self):
        for run_id in ("", "0", "1/attempts/2", "1?other=1"):
            with patch.dict(os.environ, GITHUB_RUN_ID=run_id), patch.object(release, "gh", return_value="[[]]") as gh, \
                    self.assertRaisesRegex(release.ReleaseError, "GITHUB_RUN_ID"):
                release.authorize(COMMIT, "v0.3.0", TAG_OID)
            self.assertEqual(gh.call_count, 1)
        for change in ({"id": 42}, {"event": "workflow_dispatch"}, {"head_sha": "2" * 40},
                       {"head_repository": {"full_name": "other/repo"}}, {"path": ".github/workflows/ci.yml"}):
            with patch.dict(os.environ, GITHUB_RUN_ID=RUN_ID), \
                    patch.object(release, "gh", side_effect=["[[]]", json.dumps({**release_run(), **change})]), \
                    self.assertRaisesRegex(release.ReleaseError, "release workflow run"):
                release.authorize(COMMIT, "v0.3.0", TAG_OID)

    def test_only_official_public_repository_can_issue_tags(self):
        for repo in ({"full_name": OFFICIAL, "visibility": "private"}, {"full_name": OFFICIAL, "visibility": "internal"},
                     {"full_name": OFFICIAL}, {"full_name": "other/repo", "visibility": "public"}):
            with patch.object(release, "gh", side_effect=["[[]]", json.dumps(repo)]) as gh, \
                    patch.object(sys, "argv", ["release.py", "pretag", COMMIT, "v0.3.0"]), \
                    self.assertRaisesRegex(release.ReleaseError, "official public"):
                release.main()
            self.assertEqual(gh.call_args.args, ("api", f"repos/{OFFICIAL}"))

    def test_pretag_requires_latest_main_push_and_both_jobs(self):
        for fault in ("main", "event", "branch", "fork", "missing", "cancelled", "skipped", "wrong-sha", "duplicate",
                      "missing-date", "future-date", None):
            repo, main, runs, response = ci_responses(completed="2020-01-01T00:00:01Z")
            run, jobs = runs["workflow_runs"][0], response["jobs"]
            if fault == "main":
                main["object"]["sha"] = "2" * 40
            elif fault == "event":
                run["event"] = "pull_request"
            elif fault == "branch":
                run["head_branch"] = "feat/x"
            elif fault == "fork":
                run["head_repository"]["full_name"] = "other/repo"
            elif fault == "missing":
                jobs.pop()
            elif fault == "cancelled":
                run["conclusion"] = fault
            elif fault == "skipped":
                jobs[1]["conclusion"] = fault
            elif fault == "wrong-sha":
                jobs[0]["head_sha"] = "2" * 40
            elif fault == "duplicate":
                jobs[1] = jobs[0]
            elif fault == "missing-date":
                jobs[0].pop("completed_at")
            elif fault == "future-date":
                jobs[1]["completed_at"] = "9999-12-31T23:59:59Z"
            replies = ["[[]]", *map(json.dumps, (repo, main, runs, response))]
            with self.subTest(fault=fault), patch.object(release, "gh", side_effect=replies) as gh, \
                    patch.dict(os.environ, GITHUB_RUN_ID=""), \
                    patch.object(sys, "argv", ["release.py", "pretag", COMMIT, "v0.3.0"]):
                if fault:
                    with self.assertRaises(release.ReleaseError):
                        release.main()
                else:
                    with patch.object(sys.stdout, "write") as output:
                        release.main()
                    output.assert_called_once_with("2020-01-01T00:00:01Z")
                    self.assertEqual(gh.call_count, 5)
                    self.assertIn(f"actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={COMMIT}&per_page=1",
                                  gh.call_args_list[3].args[1])
                self.assertTrue(all(call.args[0] == "api" and call.args[1].startswith(f"repos/{OFFICIAL}")
                                    for call in gh.call_args_list))

    def test_workflows_pin_actions_and_scope_secrets(self):
        workflows = SCRIPTS.parent / ".github/workflows"
        for file in ("ci.yml", "release.yml"):
            text = (workflows / file).read_text(encoding="utf-8")
            for line in text.splitlines():
                if line.strip().startswith("uses:"):
                    self.assertRegex(line, r"uses: [\w/-]+@[a-f0-9]{40} \#")
            self.assertLess(text.index("actions/setup-node@"), text.index("scripts/test_release.py"))
            if file == "ci.yml":
                self.assertNotIn("secrets.", text)
        steps = text.split("      - name: ")
        checkout, = (step for step in steps if "ref: refs/heads/main" in step)
        self.assertIn("fetch-depth: 0", checkout)
        self.assertIn("RELEASE_TAG_OID: ${{ needs.authorize.outputs.tag_oid }}", text)
        signed = [step for step in steps if "secrets." in step]
        self.assertEqual(len(signed), 1)
        self.assertEqual(text.count("secrets."), 2)
        for expected in ("github.event_name == 'push'", "github.ref_type == 'tag'", OFFICIAL,
                         "needs.authorize.outputs.verified == 'true'", "APP_VERSION: ${{ needs.authorize.outputs.version }}",
                         "TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
                         "TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}"):
            self.assertIn(expected, signed[0])
        self.assertNotIn("workflow_dispatch", signed[0])
        self.assertIn("--no-bundle", text)
        bundle, = (step for step in steps if "tauri.js bundle --ci" in step)
        self.assertIn('"createUpdaterArtifacts":false', bundle)
        self.assertNotRegex(bundle, r"--no-(?:binary-patching|sign)|secrets\.")
        archive, = (step for step in steps if "COPYFILE_DISABLE=1 /usr/bin/tar -czf" in step)
        self.assertIn("github.event_name == 'push'", archive)
        self.assertIn("codesign --verify --deep --strict", archive)
        self.assertLess(steps.index(bundle), steps.index(archive))
        self.assertLess(steps.index(archive), steps.index(signed[0]))
        body = signed[0].split("        run: |\n", 1)[1]
        self.assertIn('node node_modules/@tauri-apps/cli/tauri.js signer sign --app-version "$APP_VERSION"', body)
        self.assertNotRegex(body, r"\$\{\{|\b(?:pnpm|bundle|cargo|python|tar|codesign)\s|--private-key|--password")

        # Exercise the actual Git Bash quoting and native Node boundary before pnpm install.
        with tempfile.TemporaryDirectory(prefix="nai sign ") as tmp:
            root = Path(tmp).resolve()
            cli = root / "node_modules/@tauri-apps/cli/tauri.js"
            cli.parent.mkdir(parents=True)
            cli.write_text(r'''
const fs = require('node:fs');
if (!process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) process.exit(2);
fs.appendFileSync('calls', JSON.stringify(process.argv.slice(2)) + '\n');
console.log('suppressed stdout'); console.error('suppressed stderr');
''', encoding="ascii")
            env = {k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP")}
            directory = root / "bundle & $literal"
            version = "1.2.34"
            env.update({"APP_VERSION": version, "GITHUB_REF": f"refs/tags/v{version}", "BUNDLE_DIR": str(directory),
                        "NODE_OPTIONS": "--invalid", "TAURI_SIGNING_PRIVATE_KEY_PATH": "forbidden",
                        "TAURI_SIGNING_PRIVATE_KEY": "dW50cnVzdGVkIGNvbW1lbnQ6I" + "A" * 220,
                        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": ""})
            expected = []
            command = [BASH, "--noprofile", "--norc", "-eo", "pipefail", "-c", body]
            for system, label in (("macOS", "macos-arm64"), ("Windows", "windows-x64")):
                for path, name in release.sources(label, version, True).items():
                    if name in release.UPDATES.values():
                        target = directory / path
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(b"fixture")
                        expected.append(["signer", "sign", "--app-version", version, target])
                result = subprocess.run(command, cwd=root, env={**env, "RUNNER_OS": system}, capture_output=True)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
            # Failed [[ ... ]] alone does not abort macOS Bash 3.2, even with -e.
            for invalid in ({"APP_VERSION": "1.2.35"}, {"BUNDLE_DIR": str(root)}, {"TAURI_SIGNING_PRIVATE_KEY": "file"}):
                result = subprocess.run(command, cwd=root, env={**env, "RUNNER_OS": "macOS", **invalid}, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
            calls = [json.loads(line) for line in (root / "calls").read_text(encoding="utf-8").splitlines()]
            self.assertCountEqual([[*args, Path(path)] for *args, path in calls], expected)


# The private key never leaves this single Node process. Only the public box and detached
# signatures are returned; test files are in a disposable directory, not the checkout.
SIGN_FIXTURES = r'''
const {generateKeyPairSync, randomBytes, createHash, sign} = require('node:crypto');
const {readFileSync, writeFileSync} = require('node:fs');
const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const raw = Buffer.from(publicKey.export({format:'jwk'}).x, 'base64url');
const id = randomBytes(8);
const label = Buffer.from(id).reverse().toString('hex').toUpperCase();
const b64 = value => Buffer.from(value).toString('base64');
const box = b64(Buffer.concat([Buffer.from('Ed'), id, raw]));
const {files, version, extra, override} = JSON.parse(readFileSync(0, 'utf8'));
for (const name of files) {
  const digest = createHash('blake2b512').update(readFileSync(name)).digest();
  const sig = sign(null, digest, privateKey);
  const packet = b64(Buffer.concat([Buffer.from('ED'), id, sig]));
  const body = `timestamp:1798300800\tfile:${override || require('node:path').basename(name)}\tversion:${version}${extra}`;
  const global = b64(sign(null, Buffer.concat([sig, Buffer.from(body)]), privateKey));
  writeFileSync(name + '.sig', b64(`untrusted comment: signature from tauri secret key\n${packet}\ntrusted comment: ${body}\n${global}\n`));
}
process.stdout.write(b64(`untrusted comment: minisign public key: ${label}\n${box}\n`));
'''


class InstallerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="nai-assets-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.mac, self.windows, self.out = (self.root / name for name in ("macOS", "Windows", "out"))
        self.bundle = self.root / "fake bundle"
        self.paths = {
            release.DMG: "dmg/NAI Local Studio_0.3.0_aarch64.dmg",
            release.APP: "macos/NAI Local Studio.app.tar.gz",
            release.NSIS: "nsis/NAI Local Studio_0.3.0_x64-setup.exe",
            release.MSI: "msi/NAI Local Studio_0.3.0_x64_en-US.msi",
        }
        contents = {release.DMG: b"dmg" + b"koly" + bytes(508), release.APP: b"\x1f\x8b\x08app",
                    release.NSIS: b"MZnsis", release.MSI: bytes.fromhex("d0cf11e0a1b11ae1") + b"msi"}
        for name, path in self.paths.items():
            source = self.bundle / path
            source.parent.mkdir(parents=True, exist_ok=True)
            source.write_bytes(contents[name])
        self.stage()
        self.repo, self.tag, self.commit = OFFICIAL, "v0.3.0", COMMIT
        self.endpoint = f"repos/{self.repo}/releases/123"
        self.draft = {"id": 123, "draft": True, "prerelease": False, "tag_name": self.tag, "html_url": "https://example.invalid/draft"}
        self.enterContext(patch.dict(os.environ, GITHUB_RUN_ID=RUN_ID, RELEASE_TAG_OID=TAG_OID))
        self.enterContext(patch.object(release, "gh", side_effect=AssertionError("Unexpected GitHub call")))
        self.enterContext(patch.object(release, "committed_release", side_effect=lambda *_: self.info))

    def stage(self, version="0.3.0", extra="", override=""):
        files = [str(self.bundle / path) for name, path in self.paths.items() if name != release.DMG]
        payload = json.dumps({"files": files, "version": version, "extra": extra, "override": override})
        env = {k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "WINDIR")}
        public = subprocess.check_output(["node", "-e", SIGN_FIXTURES], cwd=self.root, env=env, input=payload, text=True)
        self.info = release.Release("0.3.0", public, NOTES, "2026-12-26T08:00:00Z")
        for label, directory in (("macos-arm64", self.mac), ("windows-x64", self.windows)):
            if directory.exists():
                shutil.rmtree(directory)
            release.stage(label, self.bundle, directory, "0.3.0", signed=True)

    def rehash(self):
        digests = {name: release.sha256(self.out / name) for name in release.ASSETS}
        (self.out / release.SUMS).write_bytes(release.manifest(digests))

    def assemble(self):
        release.assemble(self.mac, self.windows, self.out, self.info)
        return [{"name": name, "size": (self.out / name).stat().st_size,
                 "digest": "sha256:" + hashlib.sha256((self.out / name).read_bytes()).hexdigest(), "state": "uploaded"}
                for name in [*release.ASSETS, release.SUMS]]

    def local_build(self):
        self.enterContext(patch.object(release, "local_source", return_value=self.info))
        directory = self.root / "local mac"
        return directory, release.stage_local_macos(COMMIT, self.bundle, directory)

    def test_mac_receipt_binds_the_signed_app_dmg_and_exact_commit(self):
        directory, digest = self.local_build()
        files = {p.name: release.sha256(p) for p in self.mac.iterdir()}
        self.assertEqual(digest, release.macos_digest(COMMIT, files))
        self.assertEqual(release.macos_receipt(COMMIT, directory, self.info), digest)
        with self.assertRaises(FileExistsError):
            release.stage_local_macos(COMMIT, self.bundle, directory)
        with self.assertRaisesRegex(release.ReleaseError, "receipt"):
            release.macos_receipt("3" * 40, directory, self.info)
        for name in files:
            path = directory / "macos" / name
            original = path.read_bytes()
            path.write_bytes(b"other" + original if name == release.DMG else original + b"X")
            with self.subTest(name=name), self.assertRaises(release.ReleaseError):
                release.attest_local_macos(COMMIT, directory)
            path.write_bytes(original)
        (directory / "receipt.json").write_bytes(b"{}")
        with self.assertRaisesRegex(release.ReleaseError, "receipt"):
            release.attest_local_macos(COMMIT, directory)

    def test_attest_requires_the_owner_and_untagged_main_then_confirms_the_public_digest(self):
        directory, digest = self.local_build()
        repo, main, _, _, statuses = local_ci(digest=digest)
        owner = "cyhmforever-star\n"
        with patch.object(release, "local_tag", return_value=(None, None)) as tag:
            replies = [owner, *map(json.dumps, (repo, main, [[]], [], statuses[0], statuses))]
            with patch.object(release, "gh", side_effect=replies) as gh:
                self.assertEqual(release.attest_local_macos(COMMIT, directory), digest)
            tag.assert_called_once_with(COMMIT, self.tag, optional=True)
            self.assertEqual(gh.call_args_list[-2].args, (
                "api", f"repos/{OFFICIAL}/statuses/{COMMIT}", "-X", "POST", "-f", "state=success",
                "-f", f"context={release.LOCAL_CONTEXT}", "-f", f"description={release.LOCAL_DESCRIPTION}{digest}",
            ))
            for failure in (["someone-else"], [*replies[:4], json.dumps([{"ref": "refs/tags/v0.3.0"}])], replies[:5]):
                if len(failure) == 5 and failure[-1] == "[]":
                    tag.return_value = (TAG_OID, None)
                with patch.object(release, "gh", side_effect=failure) as gh, self.assertRaises(release.ReleaseError):
                    release.attest_local_macos(COMMIT, directory)
                self.assertFalse(any("POST" in call.args for call in gh.call_args_list))

    def test_hybrid_publisher_checks_local_receipt_before_fetching_windows(self):
        directory, digest = self.local_build()
        tagged = release.actions_time(TAGGED)
        with patch.object(release, "local_tag", return_value=(TAG_OID, tagged)), \
                patch.object(release, "authorize", return_value=(tagged, "0" * 64)) as auth, \
                patch("windows_artifact.stage_windows") as fetch, patch.object(release, "publish") as promote:
            with self.assertRaisesRegex(release.ReleaseError, "accepted build"):
                release.publish_local_macos(COMMIT, self.tag, directory, RUN_ID)
            fetch.assert_not_called()
            promote.assert_not_called()
            auth.return_value = (tagged, digest)
            fetch.side_effect = lambda *args: shutil.copytree(self.windows, args[-1])
            release.publish_local_macos(COMMIT, self.tag, directory, RUN_ID)
            self.assertEqual(fetch.call_args.args[:-1], (release, RUN_ID, COMMIT, self.tag))
            self.assertEqual(promote.call_args.args[:3], (OFFICIAL, self.tag, COMMIT))
            self.assertEqual(promote.call_args.kwargs, {"local": release.LocalPublication(RUN_ID, TAG_OID, tagged)})

    def test_hybrid_publish_rechecks_the_local_digest_before_and_after_draft_upload(self):
        assets = self.assemble()
        local = release.LocalPublication(RUN_ID, TAG_OID, release.actions_time(TAGGED))
        digest = release.macos_digest(COMMIT, {p.name: release.sha256(p) for p in self.mac.iterdir()})
        for fault in ("before", "after", "cloud", None):
            checks = local_ci(digest="0" * 64 if fault == "before" else digest)
            recheck = local_ci(digest="0" * 64 if fault == "after" else digest)
            replies = ["[[]]", *map(json.dumps, (release_run(), *tag_responses(), *checks)),
                       self.draft["html_url"], *map(json.dumps, recheck), json.dumps(tag_responses()[0]),
                       json.dumps([[self.draft]]), json.dumps({**self.draft, "body": NOTES, "assets": assets}),
                       json.dumps({**self.draft, "draft": False})]
            with self.subTest(fault=fault), patch.object(release, "gh", side_effect=replies) as gh, patch("builtins.print"):
                if fault:
                    with self.assertRaises(release.ReleaseError):
                        release.publish(OFFICIAL, self.tag, COMMIT, self.out, local=None if fault == "cloud" else local)
                else:
                    release.publish(OFFICIAL, self.tag, COMMIT, self.out, local=local)
                self.assertEqual(any("--draft" in call.args for call in gh.call_args_list), fault in ("after", None))
                self.assertEqual(any("PATCH" in call.args for call in gh.call_args_list), fault is None)

    def test_assemble_exact_ascii_names_and_checksums(self):
        self.assemble()
        updates = {"darwin-aarch64": "nai-local-studio-macos-arm64.app.tar.gz",
                   "windows-x86_64": "nai-local-studio-windows-x64-setup.exe",
                   "windows-x86_64-msi": "nai-local-studio-windows-x64.msi"}
        names = {"nai-local-studio-macos-arm64.dmg", "latest.json", *updates.values(), *(n + ".sig" for n in updates.values())}
        self.assertEqual({p.name for p in self.out.iterdir()}, {*names, "SHA256SUMS"})
        lines = [hashlib.sha256((self.out / n).read_bytes()).hexdigest() + f"  {n}\n" for n in sorted(names)]
        self.assertEqual((self.out / "SHA256SUMS").read_bytes(), "".join(lines).encode("ascii"))
        latest = json.loads((self.out / "latest.json").read_bytes())
        expected = {target: {"url": f"https://github.com/{OFFICIAL}/releases/download/v0.3.0/{name}",
                             "signature": (self.out / (name + ".sig")).read_bytes().decode("ascii")}
                    for target, name in updates.items()}
        self.assertEqual(latest, {"version": "0.3.0", "notes": NOTES, "pub_date": "2026-12-26T08:00:00Z", "platforms": expected})

    def test_signed_staging_verifies_each_platform_before_artifact_upload(self):
        env = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": f"refs/tags/{self.tag}",
               "GITHUB_REPOSITORY": OFFICIAL, "GITHUB_SHA": COMMIT}
        for label, name in (("macos-arm64", release.APP), ("windows-x64", release.MSI)):
            dest = self.root / label
            with patch.dict(os.environ, env), patch.object(release, "checked_out_commit", return_value=COMMIT), \
                    patch.object(release, "committed_config", return_value=("0.3.0", self.info.pubkey)), \
                    patch.object(sys, "argv", ["release.py", "stage", label, str(self.bundle), str(dest)]):
                release.main()
                self.assertTrue((dest / (name + ".sig")).is_file())
                shutil.rmtree(dest)
                (self.bundle / (self.paths[name] + ".sig")).write_bytes(b"invalid")
                with self.assertRaisesRegex(release.ReleaseError, "signature"):
                    release.main()

    def test_manual_staging_uses_no_updater_artifacts_even_if_present(self):
        for label, expected in (("macos-arm64", {release.DMG}), ("windows-x64", {release.NSIS, release.MSI})):
            dest = self.root / label
            with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF_TYPE": "tag",
                                         "GITHUB_REF": f"refs/tags/{self.tag}"}), patch.object(release, "checked_out_commit", return_value=COMMIT), \
                    patch.object(release, "committed_config", return_value=("0.3.0", "")), \
                    patch.object(sys, "argv", ["release.py", "stage", label, str(self.bundle), str(dest)]):
                release.main()
            self.assertEqual({p.name for p in dest.iterdir()}, expected)

    def test_wrong_version_cannot_use_stale_installer(self):
        destination = self.root / "stage"
        with self.assertRaisesRegex(release.ReleaseError, "Missing, empty"):
            release.stage("windows-x64", self.bundle, destination, "0.1.0", signed=True)
        self.assertFalse(destination.exists())

    def test_assemble_rejects_missing_extra_or_empty_assets(self):
        installer = self.windows / release.NSIS
        data = installer.read_bytes()
        installer.unlink()
        with self.assertRaisesRegex(release.ReleaseError, "incomplete asset set"):
            self.assemble()
        installer.write_bytes(b"")
        with self.assertRaisesRegex(release.ReleaseError, "empty or non-regular"):
            self.assemble()
        installer.write_bytes((self.windows / release.MSI).read_bytes())
        with self.assertRaisesRegex(release.ReleaseError, "format"):
            self.assemble()
        installer.write_bytes(data)
        (self.windows / "unexpected.exe").touch()
        with self.assertRaisesRegex(release.ReleaseError, "incomplete asset set"):
            self.assemble()
        self.assertFalse(self.out.exists())

    def test_reject_parent_traversal_and_symlinks(self):
        with self.assertRaisesRegex(release.ReleaseError, "Unsafe"):
            release.assemble(self.mac / ".." / self.mac.name, self.windows, self.out, self.info)
        if os.name != "nt":
            alias = self.root / "alias"
            alias.symlink_to(self.bundle, target_is_directory=True)
            with self.assertRaisesRegex(release.ReleaseError, "Unsafe"):
                release.stage("macos-arm64", alias, self.out, "0.3.0", signed=True)
            path = self.mac / (release.APP + ".sig")
            path.unlink()
            path.symlink_to(self.bundle / (self.paths[release.APP] + ".sig"))
            with self.assertRaisesRegex(release.ReleaseError, "Unsafe"):
                self.assemble()

    def test_authentic_wrong_version_name_and_duplicate_signed_fields_fail(self):
        for changes in ({"version": "0.2.0"}, {"extra": "\tversion:0.2.0"}, {"extra": "\tfile:../other"},
                        {"override": "../NAI Local Studio.app.tar.gz"}, {"override": "NAI Local Studio_0.3.0_x64-setup.exe"}):
            self.stage(**changes)
            with self.assertRaisesRegex(release.ReleaseError, "signature"):
                self.assemble()
            shutil.rmtree(self.out)

    def test_rehashing_each_tampered_package_cannot_bypass_publish_verification(self):
        self.assemble()
        for name in (release.APP, release.NSIS, release.MSI):
            path = self.out / name
            original = path.read_bytes()
            path.write_bytes(original + b"changed")
            self.rehash()
            with self.subTest(name=name), self.assertRaisesRegex(release.ReleaseError, "signature"):
                release.publish(self.repo, self.tag, self.commit, self.out)
            path.write_bytes(original)

    def test_global_signature_key_id_comment_and_noncanonical_base64_rejected(self):
        self.assemble()
        path = self.out / (release.APP + ".sig")
        encoded = path.read_bytes()
        decoded = base64.b64decode(encoded)
        headers = decoded.split(b"\n")
        packet = bytearray(base64.b64decode(headers[1]))
        packet[2] ^= 1
        flipped = bytearray(base64.b64decode(headers[3]))
        flipped[0] ^= 1
        malformed = [decoded.replace(b"timestamp:1798", b"timestamp:1799"), decoded.replace(headers[3], base64.b64encode(flipped)),
                     decoded.replace(headers[1], base64.b64encode(packet)), decoded.replace(b"trusted comment: ", b"ignored: "),
                     decoded + b"extra\n", decoded.replace(b"version:0.3.0", b"version:0.2.0")]
        for bad in [encoded + b"\n", b"garbage", (self.out / (release.MSI + ".sig")).read_bytes(),
                    *(base64.b64encode(raw) for raw in malformed)]:
            path.write_bytes(bad)
            self.rehash()
            with self.assertRaisesRegex(release.ReleaseError, "signature"):
                release.publish(self.repo, self.tag, self.commit, self.out)
        path.write_bytes(encoded)
        self.rehash()
        self.stage()  # newly generated public key, same source names and version
        with self.assertRaisesRegex(release.ReleaseError, "signature"):
            release.publish(self.repo, self.tag, self.commit, self.out)

    def test_manifest_is_rebuilt_not_trusted_after_rehash(self):
        self.assemble()
        path = self.out / release.LATEST
        good = path.read_text(encoding="utf-8")
        for broken in (good.replace("github.com", "github.com.invalid"), good.replace("nai-local-studio-macos", "../other"),
                       good.replace("0.3.0", "0.2.0", 1), good.replace("08:00:00Z", "25:00:00+08:00"),
                       good.replace("本版", "旧版"), good.replace("windows-x86_64-msi", "windows-x86_64"),
                       good.replace('"url":', '"extra":true,"url":', 1), '{"version":"0.3.0",' + good[1:],
                       good.replace('"signature": "', '"signature": "bad', 1)):
            path.write_bytes(broken.encode("utf-8"))
            self.rehash()
            with self.assertRaisesRegex(release.ReleaseError, "latest.json"):
                release.publish(self.repo, self.tag, self.commit, self.out)

    def test_tampered_checksum_prevents_any_api_access(self):
        self.assemble()
        with self.assertRaisesRegex(release.ReleaseError, "repository"):
            release.publish("other/repo", self.tag, self.commit, self.out)
        extra = self.out / "extra.sig"
        extra.touch()
        with self.assertRaisesRegex(release.ReleaseError, "incomplete asset set"):
            release.publish(self.repo, self.tag, self.commit, self.out)
        extra.unlink()
        (self.out / release.SUMS).write_bytes(b"tampered")
        with patch.object(release, "gh") as gh, self.assertRaisesRegex(release.ReleaseError, "SHA256SUMS"):
            release.publish(self.repo, self.tag, self.commit, self.out)
        gh.assert_not_called()

    def test_existing_release_and_draft_never_modified(self):
        self.assemble()
        for draft in (True, False):
            with self.subTest(draft=draft), patch.object(
                release, "gh", return_value=json.dumps([[], [{**self.draft, "draft": draft}]]),
            ) as gh, self.assertRaisesRegex(release.ReleaseError, "already exists"):
                release.publish(self.repo, self.tag, self.commit, self.out)
            gh.assert_called_once_with("api", f"repos/{self.repo}/releases?per_page=100", "--paginate", "--slurp")

    def test_remote_tag_requires_exact_scanned_object_name_and_direct_commit(self):
        ref, annotation = tag_responses()
        for change in ({"sha": "3" * 40}, {"tag": "v0.2.0"}, {"tagger": None},
                       {"object": {"type": "commit", "sha": "3" * 40}}, {"object": {"type": "tag", "sha": COMMIT}}):
            with self.subTest(change=change), patch.object(release, "api", side_effect=[
                [[]], release_run(), ref, {**annotation, **change},
            ]) as api, self.assertRaises(release.ReleaseError):
                release.authorize(COMMIT, self.tag, TAG_OID)
            api.assert_called_with(f"git/tags/{TAG_OID}")
        for obj in ({"type": "commit", "sha": COMMIT}, {"type": "tag", "sha": "3" * 40}):
            with patch.object(release, "api", side_effect=[[[]], release_run(), {"object": obj}]), \
                    self.assertRaisesRegex(release.ReleaseError, "verified annotated tag"):
                release.authorize(COMMIT, self.tag, TAG_OID)

    def mock_publication(self, assets, moved=False, *, body=NOTES, recheck=None):
        tag = {"object": {"type": "tag", "sha": "3" * 40 if moved else TAG_OID}}
        return patch.object(release, "gh", side_effect=[
            *approval_replies(), self.draft["html_url"] + "\n", *map(json.dumps, recheck or ci_responses()),
            json.dumps(tag), json.dumps([[self.draft]]), json.dumps({**self.draft, "body": body, "assets": assets}),
            json.dumps({**self.draft, "draft": False}),
        ])

    def test_only_complete_verified_draft_is_promoted(self):
        assets = self.assemble()
        with self.mock_publication(assets, body=NOTES.replace("\n", "\r\n") + "\r\n") as gh, patch("builtins.print"):
            release.publish(self.repo, self.tag, self.commit, self.out)
        upload = next(call for call in gh.call_args_list if call.args[0] == "release")
        create = upload.args
        self.assertEqual(create[:3], ("release", "create", self.tag))
        self.assertIn("--verify-tag", create)
        self.assertIn("--draft", create)
        self.assertEqual(create[create.index("--notes-file") + 1], "-")
        self.assertEqual(upload.kwargs, {"stdin": NOTES})
        self.assertEqual({Path(path).name for path in create[-9:]}, {*release.ASSETS, release.SUMS})
        for path in ("git/ref/heads/main", "actions/runs/7/jobs?filter=latest&per_page=100", f"git/ref/tags/{self.tag}"):
            self.assertEqual(sum(call.args == ("api", f"repos/{self.repo}/{path}") for call in gh.call_args_list), 2)
        self.assertEqual(gh.call_args_list[-2].args, ("api", self.endpoint))
        self.assertEqual(gh.call_args.args, ("api", "-X", "PATCH", self.endpoint, "-F", "draft=false", "-f", "make_latest=true"))

    def test_draft_notes_must_match_the_committed_changelog(self):
        assets = self.assemble()
        for body in (None, "", " " + NOTES, NOTES + "\nextra", NOTES.replace("\n\n", "\n")):
            with self.subTest(body=body), self.mock_publication(assets, body=body) as gh, \
                    self.assertRaisesRegex(release.ReleaseError, "release notes"):
                release.publish(self.repo, self.tag, self.commit, self.out)
            self.assertEqual(gh.call_args.args, ("api", self.endpoint))
            self.assertFalse(any("PATCH" in call.args for call in gh.call_args_list))

    def test_main_ci_and_visibility_drift_leave_the_draft_unpublished(self):
        assets = self.assemble()
        for change in ("main", "visibility", "run", "job", "late-job"):
            checks = ci_responses()
            repo, main, runs, response = checks
            if change == "main":
                main["object"]["sha"] = "2" * 40
            elif change == "visibility":
                repo["visibility"] = "private"
            elif change == "run":
                runs["workflow_runs"][0]["status"] = "in_progress"
            elif change == "job":
                response["jobs"][0]["conclusion"] = "failure"
            else:
                response["jobs"][1]["completed_at"] = TAGGED
            with self.subTest(change=change), self.mock_publication(assets, recheck=checks) as gh, \
                    self.assertRaises(release.ReleaseError):
                release.publish(self.repo, self.tag, self.commit, self.out)
            self.assertTrue(any("--draft" in call.args for call in gh.call_args_list))
            self.assertFalse(any("PATCH" in call.args for call in gh.call_args_list))

    def test_superseded_before_or_during_upload_never_promotes(self):
        self.assemble()
        newer = {**self.draft, "draft": False, "tag_name": "v0.10.0"}
        after = [*approval_replies(), self.draft["html_url"], *map(json.dumps, ci_responses()),
                 json.dumps(tag_responses()[0])]
        for prefix in ([], after):
            with patch.object(release, "gh", side_effect=[*prefix, json.dumps([[self.draft], [newer]])]) as gh:
                with self.assertRaisesRegex(release.ReleaseError, "replace latest"):
                    release.publish(self.repo, self.tag, self.commit, self.out)
                self.assertTrue(all("PATCH" not in call.args for call in gh.call_args_list))

    def test_failed_upload_does_not_promote_draft(self):
        self.assemble()
        with patch.object(release, "gh", side_effect=[
            *approval_replies(), subprocess.CalledProcessError(1, "mock gh release create"),
        ]) as gh, self.assertRaises(subprocess.CalledProcessError):
            release.publish(self.repo, self.tag, self.commit, self.out)
        self.assertEqual(gh.call_count, len(approval_replies()) + 1)
        self.assertIn("--draft", gh.call_args.args)

    def test_partial_or_moved_draft_stays_unpublished(self):
        assets = self.assemble()
        for uploaded, moved in ((assets[:-1], False), (assets, True), ([assets[0], *assets], False),
                                ([{**assets[0], "digest": "sha256:wrong"}, *assets[1:]], False)):
            with self.subTest(assets=len(uploaded), moved=moved), self.mock_publication(uploaded, moved) as gh:
                with self.assertRaises(release.ReleaseError):
                    release.publish(self.repo, self.tag, self.commit, self.out)
                self.assertTrue(all("PATCH" not in call.args for call in gh.call_args_list))

    def test_manual_dispatch_forks_or_ref_mismatch_cannot_sign_or_publish(self):
        event = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": f"refs/tags/{self.tag}",
                 "GITHUB_REPOSITORY": OFFICIAL, "GITHUB_SHA": COMMIT}
        for change in ({"GITHUB_EVENT_NAME": "workflow_dispatch"}, {"GITHUB_REPOSITORY": "other/repo"},
                       {"GITHUB_REF_TYPE": "branch"}, {"GITHUB_SHA": "2" * 40}, {"GITHUB_REF": "refs/tags/v0.3.0/../x"}):
            for task in (["authorize"], ["publish", "out"], ["assemble", "mac", "win", "out"]):
                with patch.dict(os.environ, {**event, **change}), patch.object(release, "checked_out_commit", return_value=COMMIT), \
                        patch.object(sys, "argv", ["release.py", *task]), patch.object(release, "gh") as gh:
                    with self.assertRaises(release.ReleaseError):
                        release.main()
                    gh.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
