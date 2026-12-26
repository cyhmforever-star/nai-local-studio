#!/usr/bin/env python3
"""Offline regressions: temporary Git repositories and mock GitHub API responses."""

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

SCRIPTS = Path(__file__).resolve().parent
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
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GH_", "GITHUB_"))}
        self.env.update(HOME=str(home), XDG_CONFIG_HOME=str(home), GIT_CONFIG_NOSYSTEM="1",
                        GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="file",
                        GIT_AUTHOR_NAME="CI", GIT_AUTHOR_EMAIL="ci@example.invalid",
                        GIT_COMMITTER_NAME="CI", GIT_COMMITTER_EMAIL="ci@example.invalid",
                        GIT_OPTIONAL_LOCKS="0", PYTHON=Path(sys.executable).as_posix())
        self.git("init", "-q", "-b", "main")
        shutil.copytree(SCRIPTS, self.repo / "scripts", ignore=shutil.ignore_patterns("__pycache__"))
        self.write("package.json", '{"name":"nai-desktop-studio","version":"0.2.0"}\n')
        self.write("src-tauri/Cargo.toml", '[package]\nname = "nai-desktop-studio"\nversion = "0.2.0"\n'
                   '[dependencies.example]\nversion = "9.9.9"\n')
        self.write("src-tauri/Cargo.lock", 'version = 4\n[[package]]\nname = "nai-desktop-studio"\nversion = "0.2.0"\n'
                   '[[package]]\nname = "nai-desktop-studio"\nversion = "1.0.0"\nsource = "registry+https://example.invalid"\n')
        self.write("src-tauri/tauri.conf.json", '{"productName":"NAI Local Studio","version":"0.2.0"}\n')
        self.git("add", "--", "package.json", "src-tauri", "scripts")
        self.git("commit", "-qm", "v0.2.0 fixture")
        self.sha = self.git("rev-parse", "HEAD").strip()

        bin_dir = self.root / "bin"
        self.shim_env = {**self.env, "GIT_SHIM_REAL": Path(GIT).as_posix(),
                         "GIT_SHIM_LOG": self.log.as_posix()}
        self.shim(bin_dir, "git", 'case "$1" in\n'
                  'push) printf "push %s\\n" "$*" >> "$GIT_SHIM_LOG"; exit 0 ;;\n'
                  'ls-remote) printf "ls-remote\\n" >> "$GIT_SHIM_LOG" ;;\n'
                  'tag) printf "tag\\n" >> "$GIT_SHIM_LOG" ;;\n'
                  'esac\nexec "$GIT_SHIM_REAL" "$@"\n')
        self.shim(bin_dir, "gh", 'echo gh >> "$GIT_SHIM_LOG"; exit 99\n')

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
            [[ $(command -v git) -ef "$bin/git" && $(command -v gh) -ef "$bin/gh" ]] || exit 97
            source "$0"
        '''
        command = [BASH, "--noprofile", "--norc", "-c", launch, "scripts/publish-github.sh", *options]
        result = subprocess.run(command, cwd=self.repo, env=self.shim_env, text=True, capture_output=True)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, output)
        return output

    def other_commit(self):
        self.git("commit", "--allow-empty", "-qm", "other commit")
        return self.git("rev-parse", "HEAD").strip()

    def bare_remote(self):
        remote = self.root / "bare remote.git"
        self.git("clone", "-q", "--local", "--no-hardlinks", "--bare", ".", str(remote))
        return remote.as_posix()

    def snapshot(self):
        return (self.git("show-ref"), (self.repo / ".git/config").read_bytes(),
                (self.repo / ".git/index").read_bytes(), (self.repo / ".git/index").stat().st_mtime_ns)

    def test_dry_run_without_origin_or_gh(self):
        before = self.snapshot()
        output = self.script("--dry-run", "--tag", "v0.2.0", "--trigger-release")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])
        self.assertIn(f"{self.sha}:refs/heads/main", output)
        self.assertIn("gh workflow run", output)
        self.assertIn("Remote tag not queried", output)

    def test_dry_run_ignores_network_remote(self):
        self.git("remote", "add", "origin", "https://synthetic:private@example.invalid/test.git")
        self.shim_env["GIT_ALLOW_PROTOCOL"] = "none"
        before = self.snapshot()
        output = self.script("-n", "--tag", "v0.2.0")
        self.assertNotIn("synthetic:private", output)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])

    def test_target_branch_is_not_the_checked_out_branch(self):
        self.git("branch", "release/0.2.0", self.sha)
        self.write("package.json", '{"version":"0.3.0"}\n')
        self.git("commit", "-qam", "different version in checked out branch")
        output = self.script("-n", "--branch", "release/0.2.0", "--tag", "v0.2.0")
        self.assertIn(f"{self.sha}:refs/heads/release/0.2.0", output)

    def test_uncommitted_edit_cannot_satisfy_version(self):
        self.write("package.json", '{"version":"0.1.0"}\n')
        self.git("commit", "-qam", "stale committed package version")
        self.write("package.json", '{"version":"0.2.0"}\n')
        self.assertIn("Version mismatch", self.script("-n", "--allow-dirty", "--tag", "v0.2.0", expected=1))
        self.assertEqual(self.commands(), [])

    def test_each_committed_manifest_mismatch_is_rejected_before_remote_check(self):
        self.git("remote", "add", "origin", "https://example.invalid/nai.git")
        for name in release.MANIFESTS:
            with self.subTest(name=name):
                self.git("reset", "--hard", self.sha)
                path = self.repo / name
                self.write(name, path.read_text().replace("0.2.0", "0.1.0", 1))
                self.git("commit", "-qam", "stale version")
                self.assertIn(name, self.script("--tag", "v0.2.0", expected=1))
        self.assertEqual(self.commands(), [])

    def test_strict_tag_syntax_and_windows_limits(self):
        for tag in ("0.2.0", "v0.2", "v0.2.0-rc.1", "v0.2.0+123", "v00.2.0", "v0.256.0", "v0.2.65536"):
            with self.subTest(tag=tag):
                self.script("-n", "--tag", tag, expected=1)
        self.assertEqual(self.commands(), [])

    def test_local_annotated_matching(self):
        self.git("tag", "-a", "v0.2.0", "-m", "fixture", self.sha)
        before = self.snapshot()
        output = self.script("-n", "--tag", "v0.2.0")
        self.assertNotIn("git tag", output)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.commands(), [])

    def test_conflicting_local_lightweight_and_annotated_tags(self):
        other = self.other_commit()
        for annotate in ([], ["-a", "-m", "fixture"]):
            with self.subTest(annotate=annotate):
                self.git("tag", *annotate, "-f", "v0.2.0", self.sha)
                self.assertIn("Local release tag points to a different commit", self.script("--tag", "v0.2.0", expected=1))
                self.assertEqual(self.git("rev-parse", "HEAD").strip(), other)
        self.assertEqual(self.commands(), [])

    def test_conflicting_remote_peeled_or_lightweight_tag_prevents_any_push(self):
        other = self.other_commit()
        fetch_remote, push_remote = self.bare_remote(), (self.root / "push.git").as_posix()
        self.git("clone", "-q", "--local", "--bare", ".", push_remote)
        self.git("remote", "add", "origin", fetch_remote)
        self.git("remote", "set-url", "--push", "origin", push_remote)
        # A correct local tag must not mask a conflicting tag at the push destination.
        self.git("tag", "v0.2.0", other)
        for opts in ([], ["-a", "-m", "remote fixture"]):
            with self.subTest(opts=opts):
                self.git("--git-dir", push_remote, "tag", *opts, "-f", "v0.2.0", self.sha)
                self.assertIn("Remote release tag points to a different commit", self.script("--tag", "v0.2.0", expected=1))
        self.assertEqual(self.commands(), ["ls-remote", "ls-remote"])

    def test_matching_annotated_remote_tag_is_not_recreated_or_pushed(self):
        remote = self.bare_remote()
        self.git("remote", "add", "origin", remote)
        self.git("tag", "-a", "v0.2.0", "-m", "distinct local fixture", self.sha)
        self.git("--git-dir", remote, "tag", "-a", "v0.2.0", "-m", "remote fixture", self.sha)
        self.assertIn("leaving it unchanged", self.script("--tag", "v0.2.0"))
        probe, push = self.commands()
        self.assertEqual(probe, "ls-remote")
        self.assertNotIn("refs/tags/", push)
        self.assertIn("--no-follow-tags", push)

    def test_unreachable_remote_fails_closed(self):
        self.git("remote", "add", "origin", (self.root / "does-not-exist").as_posix())
        self.assertIn("Could not verify remote", self.script("--tag", "v0.2.0", expected=1))
        self.assertEqual(self.commands(), ["ls-remote"])

    def test_new_release_uses_one_pinned_atomic_push(self):
        self.git("remote", "add", "origin", self.bare_remote())
        self.shim_env["PATH"] = str(Path(GIT).parent) + os.pathsep + self.shim_env["PATH"]
        self.script("--tag", "v0.2.0")
        raw_tag = self.git("rev-parse", "refs/tags/v0.2.0").strip()
        self.assertEqual(self.git("rev-parse", "refs/tags/v0.2.0^{}").strip(), self.sha)
        probe, tag, push = self.commands()
        self.assertEqual((probe, tag), ("ls-remote", "tag"))
        self.assertIn("push --atomic --no-force --no-follow-tags", push)
        self.assertIn(f"{self.sha}:refs/heads/main {raw_tag}:refs/tags/v0.2.0", push)

    def test_dirty_tree_requires_opt_in(self):
        self.write("package.json", '{"version":"0.3.0"}\n')
        self.assertIn("Tracked uncommitted changes", self.script("-n", "--tag", "v0.2.0", expected=1))
        self.script("-n", "--tag", "v0.2.0", "--allow-dirty")

    def test_recursive_sensitive_path_guard_checks_index_and_target(self):
        for path in ("nested/.env.local", "nested/HANDOFF.md", "nested/归档.sqlite",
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


class InstallerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="nai-assets-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.mac, self.windows, self.out = (self.root / name for name in ("macOS", "Windows", "out"))
        self.bundle = self.root / "fake bundle"
        for templates in release.INSTALLERS.values():
            for path, name in templates.items():
                source = self.bundle / path.format(base="NAI Local Studio_0.2.0")
                source.parent.mkdir(parents=True, exist_ok=True)
                source.write_bytes(name.encode("ascii"))
        release.stage("macos-arm64", self.bundle, self.mac, "0.2.0")
        release.stage("windows-x64", self.bundle, self.windows, "0.2.0")
        self.repo, self.tag, self.commit = "owner/nai", "v0.2.0", "1" * 40
        self.endpoint = f"repos/{self.repo}/releases/123"
        self.draft = {"id": 123, "draft": True, "tag_name": self.tag, "html_url": "https://example.invalid/draft"}

    def assemble(self):
        release.assemble(self.mac, self.windows, self.out)
        return [{"name": name, "size": (self.out / name).stat().st_size,
                 "digest": "sha256:" + hashlib.sha256((self.out / name).read_bytes()).hexdigest(), "state": "uploaded"}
                for name in [*release.ASSETS, release.SUMS]]

    def test_assemble_exact_ascii_names_and_checksums(self):
        self.assemble()
        self.assertEqual({p.name for p in self.out.iterdir()}, {*release.ASSETS, release.SUMS})
        lines = [(hashlib.sha256(name.encode("ascii")).hexdigest() + f"  {name}\n") for name in release.ASSETS]
        self.assertEqual((self.out / release.SUMS).read_bytes(), "".join(lines).encode("ascii"))

    def test_wrong_version_cannot_use_stale_installer(self):
        destination = self.root / "stage"
        with self.assertRaisesRegex(release.ReleaseError, "Missing, empty"):
            release.stage("windows-x64", self.bundle, destination, "0.1.0")
        self.assertFalse(destination.exists())

    def test_assemble_rejects_missing_extra_or_empty_assets(self):
        installer = next(self.windows.iterdir())
        data = installer.read_bytes()
        installer.unlink()
        with self.assertRaisesRegex(release.ReleaseError, "incomplete asset set"):
            self.assemble()
        installer.write_bytes(b"")
        with self.assertRaisesRegex(release.ReleaseError, "empty or non-regular"):
            self.assemble()
        installer.write_bytes(data)
        (self.windows / "unexpected.exe").touch()
        with self.assertRaisesRegex(release.ReleaseError, "incomplete asset set"):
            self.assemble()
        self.assertFalse(self.out.exists())

    def test_tampered_checksum_prevents_any_api_access(self):
        self.assemble()
        (self.out / release.ASSETS[0]).write_bytes(b"tampered")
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

    def test_remote_tag_peels_annotated_objects(self):
        with patch.object(release, "gh", side_effect=[
            json.dumps({"object": {"type": "tag", "sha": "2" * 40}}),
            json.dumps({"object": {"type": "commit", "sha": self.commit}}),
        ]) as gh:
            self.assertEqual(release.remote_commit(self.repo, self.tag), self.commit)
        self.assertEqual(gh.call_args.args, ("api", f"repos/{self.repo}/git/tags/" + "2" * 40))

    def mock_publication(self, assets, moved=False):
        commit = json.dumps({"object": {"type": "commit", "sha": self.commit}})
        recheck = json.dumps({"object": {"type": "commit", "sha": "2" * 40}}) if moved else commit
        return patch.object(release, "gh", side_effect=[
            "[[]]", commit, self.draft["html_url"] + "\n", json.dumps([[self.draft]]),
            json.dumps({**self.draft, "assets": assets}), recheck,
            json.dumps({**self.draft, "draft": False}),
        ])

    def test_only_complete_verified_draft_is_promoted(self):
        assets = self.assemble()
        with self.mock_publication(assets) as gh, patch("builtins.print"):
            release.publish(self.repo, self.tag, self.commit, self.out)
        create = gh.call_args_list[2].args
        self.assertEqual(create[:3], ("release", "create", self.tag))
        self.assertIn("--verify-tag", create)
        self.assertIn("--draft", create)
        self.assertEqual({Path(path).name for path in create[-4:]}, {*release.ASSETS, release.SUMS})
        self.assertEqual(gh.call_args.args, ("api", "-X", "PATCH", self.endpoint, "-F", "draft=false"))

    def test_failed_upload_does_not_promote_draft(self):
        self.assemble()
        with patch.object(release, "gh", side_effect=[
            "[[]]", json.dumps({"object": {"type": "commit", "sha": self.commit}}),
            subprocess.CalledProcessError(1, "mock gh release create"),
        ]) as gh, self.assertRaises(subprocess.CalledProcessError):
            release.publish(self.repo, self.tag, self.commit, self.out)
        self.assertEqual(gh.call_count, 3)
        self.assertIn("--draft", gh.call_args.args)

    def test_partial_or_moved_draft_stays_unpublished(self):
        assets = self.assemble()
        for uploaded, moved in ((assets[:-1], False), (assets, True),
                                ([{**assets[0], "digest": "sha256:wrong"}, *assets[1:]], False)):
            with self.subTest(assets=len(uploaded), moved=moved), self.mock_publication(uploaded, moved) as gh:
                with self.assertRaises(release.ReleaseError):
                    release.publish(self.repo, self.tag, self.commit, self.out)
                self.assertTrue(all("PATCH" not in call.args for call in gh.call_args_list))

    def test_manual_dispatch_on_tag_cannot_publish(self):
        variables = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": "refs/tags/v0.2.0"}
        with patch.dict(os.environ, variables), patch.object(release, "checked_out_commit", return_value=self.commit), \
             patch.object(release, "committed_version", return_value="0.2.0") as check, \
             patch.object(sys, "argv", ["release.py", "publish", str(self.out)]), patch.object(release, "gh") as gh:
            with self.assertRaisesRegex(release.ReleaseError, "Only GitHub tag pushes"):
                release.main()
            gh.assert_not_called()
            check.assert_called_once_with(self.commit, "v0.2.0")


if __name__ == "__main__":
    unittest.main(verbosity=2)
