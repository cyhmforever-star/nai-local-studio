"""Offline checks for the Windows-to-local-publisher handoff."""

import hashlib
import io
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import release
from windows_artifact import stage_windows


class WindowsArtifactTests(unittest.TestCase):
    commit = "a" * 40
    tag = "v0.4.0"
    run_id = "12345"
    files = {
        release.NSIS: b"MZinstaller", release.MSI: bytes.fromhex("d0cf11e0a1b11ae1") + b"msi",
        release.NSIS + ".sig": b"nsis signature", release.MSI + ".sig": b"msi signature",
    }

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="nai windows "))).resolve()
        self.dest = self.root / "verified"
        self.run = {
            "id": 12345, "path": ".github/workflows/release.yml", "event": "push", "head_branch": self.tag,
            "head_sha": self.commit, "status": "completed", "conclusion": "success",
            "repository": {"id": 3, "full_name": release.REPO}, "head_repository": {"id": 3, "full_name": release.REPO},
        }
        self.job = {"name": "Bundle (windows-x64)", "run_id": 12345, "head_sha": self.commit,
                    "status": "completed", "conclusion": "success"}
        self.jobs = {"total_count": 3, "jobs": [
            {**self.job, "name": "Check official main, successful CI and immutable tag"}, self.job,
            {**self.job, "name": "Publish GitHub Release", "conclusion": "skipped"},
        ]}
        self.source = {"id": 12345, "head_sha": self.commit, "head_branch": self.tag,
                       "repository_id": 3, "head_repository_id": 3}
        self.asset = {"name": "nai-local-studio-windows-x64-installers", "id": 91, "workflow_run": self.source,
                      "expired": False, "expires_at": "2099-01-01T00:00:00Z"}
        self.assets = {"total_count": 1, "artifacts": [self.asset]}
        self.archive()
        responses = {"actions/runs/12345": self.run, "actions/runs/12345/jobs?filter=latest&per_page=100": self.jobs,
                     "actions/runs/12345/artifacts?per_page=100": self.assets}
        self.api = self.enterContext(patch.object(release, "api", side_effect=responses.__getitem__))
        self.config = self.enterContext(patch.object(release, "committed_config", return_value=("0.4.0", "pinned")))
        self.download = self.enterContext(patch.object(subprocess, "run", side_effect=self.gh))
        self.verify = self.enterContext(patch.object(release, "verify_packages"))

    def gh(self, command, **kwargs):
        self.assertEqual(command, ["gh", "api", f"repos/{release.REPO}/actions/artifacts/91/zip"])
        self.assertEqual(kwargs["env"]["GH_HOST"], "github.com")
        self.assertEqual(kwargs["env"]["GH_PROMPT_DISABLED"], "1")
        self.assertTrue(kwargs["check"])
        self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        kwargs["stdout"].write(self.data)

    def archive(self, files=None, *, attr=None):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as package:
            for name, content in (files or self.files).items():
                entry = zipfile.ZipInfo(name)
                entry.compress_type = zipfile.ZIP_DEFLATED
                if attr is not None and name == release.NSIS:
                    entry.external_attr = attr
                package.writestr(entry, content)
        self.set_data(data.getvalue())

    def set_data(self, data):
        self.data = data
        self.asset.update(size_in_bytes=len(data), digest="sha256:" + hashlib.sha256(data).hexdigest())

    def stage(self):
        stage_windows(release, self.run_id, self.commit, self.tag, self.dest)

    def reject(self):
        with self.assertRaises(release.ReleaseError) as error:
            self.stage()
        self.assertNotIn("private-output", str(error.exception))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_verified_download_checks_both_packages_before_exposing_files(self):
        def verify(directory, version, key, platform):
            self.assertFalse(self.dest.exists())
            self.assertEqual((version, key, platform), ("0.4.0", "pinned", "windows-x64"))
            self.assertEqual({p.name: p.read_bytes() for p in directory.iterdir()}, self.files)

        self.verify.side_effect = verify
        self.stage()
        self.config.assert_called_once_with(self.commit, self.tag)
        self.verify.assert_called_once()
        self.download.assert_called_once()
        self.assertEqual({p.name: p.read_bytes() for p in self.dest.iterdir()}, self.files)
        self.assertEqual(list(self.root.iterdir()), [self.dest])

    def test_bad_inputs_and_existing_destination_fail_before_api_calls(self):
        for field, value in (("run_id", "12/3"), ("run_id", 12345), ("run_id", "0"), ("run_id", "１２３"),
                             ("commit", "abc"), ("tag", "0.4.0"), ("tag", "v0.4.0-rc1")):
            with self.subTest(field=field, value=value), patch.object(self, field, value):
                self.reject()
        self.dest.mkdir()
        (self.dest / "keep").write_bytes(b"original")
        with self.assertRaises(release.ReleaseError):
            self.stage()
        self.assertEqual((self.dest / "keep").read_bytes(), b"original")
        self.api.assert_not_called()

    def test_only_the_exact_official_successful_run_and_windows_job_are_eligible(self):
        for obj, fields in (
            (self.run, {"id": 5, "path": ".github/workflows/ci.yml", "head_branch": "main", "head_sha": "b" * 40,
                        "event": "workflow_dispatch", "repository": {"full_name": "other/repo"},
                        "head_repository": {"full_name": "other/repo"}, "status": "queued", "conclusion": "failure"}),
            (self.job, {"name": "Bundle (macos-arm64)", "status": "in_progress", "conclusion": "skipped",
                        "head_sha": "c" * 40, "run_id": 999}),
            (self.jobs, {"total_count": 101}),
        ):
            for field, value in fields.items():
                with self.subTest(field=field, value=value), patch.dict(obj, {field: value}):
                    self.reject()
        for name in ("Bundle (macos-arm64)", self.job["name"]):
            with patch.dict(self.jobs, total_count=4, jobs=[*self.jobs["jobs"], {**self.job, "name": name}]):
                self.reject()
        self.download.assert_not_called()

    def test_missing_extra_expired_and_mismatched_artifacts_fail_before_download(self):
        for obj, fields in (
            (self.assets, {"total_count": 2, "artifacts": []}),
            (self.asset, {"id": True, "name": "other", "expired": True, "expires_at": "2020-01-01T00:00:00Z",
                          "digest": None, "size_in_bytes": 1024**3, "workflow_run": None}),
            (self.source, {"id": 123, "head_sha": "d" * 40, "head_branch": "main",
                           "repository_id": 4, "head_repository_id": 4}),
        ):
            for field, value in fields.items():
                with self.subTest(field=field, value=value), patch.dict(obj, {field: value}):
                    self.reject()
        with patch.dict(self.assets, total_count=2, artifacts=[self.asset, {**self.asset, "name": "other"}]):
            self.reject()
        self.download.assert_not_called()

    def test_download_size_digest_and_zip_contents_are_independent_checks(self):
        with patch.dict(self.asset, size_in_bytes=len(self.data) + 1):
            self.reject()
        with patch.dict(self.asset, digest="sha256:" + "0" * 64):
            self.reject()
        self.set_data(b"private-output")
        self.reject()
        self.verify.assert_not_called()

    def test_exact_flat_regular_files_only_even_when_github_digest_matches(self):
        for name in ("../escape", r"..\escape", "nested/file", "extra.exe", ""):
            files = dict(self.files)
            if name != "extra.exe":
                files.pop(release.NSIS)
            if name:
                files[name] = b"data"
            with self.subTest(name=name):
                self.archive(files)
                self.reject()
        self.archive({**self.files, "x" * len(release.NSIS): b"duplicate"})
        self.set_data(self.data.replace(b"x" * len(release.NSIS), release.NSIS.encode()))
        self.reject()
        for attr in (stat.S_IFLNK << 16, stat.S_IFDIR << 16, 0x400):
            self.archive(attr=attr)
            self.reject()
        self.archive()
        with patch("windows_artifact.MAX_INSTALLER", 8):
            self.reject()
        for name, content in ((release.NSIS, b""), (release.MSI, b"MZwrong"), (release.MSI + ".sig", b"x" * 2049)):
            self.archive({**self.files, name: content})
            self.reject()
        self.verify.assert_not_called()

    def test_failed_transport_or_signature_leaves_no_partial_staging_directory(self):
        for module, name in ((release, "api"), (subprocess, "run")):
            with patch.object(module, name, side_effect=subprocess.CalledProcessError(1, "private-output")):
                self.reject()
        self.verify.side_effect = release.ReleaseError("Invalid updater signature")
        self.reject()
        self.verify.assert_called_once()


if __name__ == "__main__":
    unittest.main()
