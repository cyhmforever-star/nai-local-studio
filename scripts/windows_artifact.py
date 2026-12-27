"""Stage the signed Windows installers from one official release workflow run."""

from datetime import UTC, datetime
import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import tempfile
import zipfile
import zlib


PLATFORM = "windows-x64"
ARTIFACT = "nai-local-studio-windows-x64-installers"
MAX_INSTALLER = 64 * 1024 * 1024
MAX_ARCHIVE = 2 * MAX_INSTALLER + 1024 * 1024


def _artifact(release, run_id, commit, tag):
    path = f"actions/runs/{run_id}"
    run = release.api(path)
    if (type(run["id"]) is not int or run["id"] != run_id
            or run["repository"]["full_name"] != release.REPO or run["head_repository"]["full_name"] != release.REPO
            or run["path"] != ".github/workflows/release.yml" or run["event"] != "push"
            or run["head_sha"] != commit or run["head_branch"] != tag
            or run["status"] != "completed" or run["conclusion"] != "success"):
        raise release.ReleaseError("Expected a successful official release run for this tag and commit")

    response = release.api(f"{path}/jobs?filter=latest&per_page=100")
    jobs = response["jobs"]
    bundles = [job for job in jobs if job["name"].startswith("Bundle (")]
    if (type(response["total_count"]) is not int or response["total_count"] != len(jobs) or len(bundles) != 1
            or bundles[0]["name"] != "Bundle (windows-x64)"
            or type(bundles[0]["run_id"]) is not int or bundles[0]["run_id"] != run_id
            or bundles[0]["head_sha"] != commit or bundles[0]["status"] != "completed"
            or bundles[0]["conclusion"] != "success"):
        raise release.ReleaseError("Expected exactly one successful Windows bundle job")

    response = release.api(f"{path}/artifacts?per_page=100")
    if (type(response["total_count"]) is not int or response["total_count"] != 1
            or len(response["artifacts"]) != 1):
        raise release.ReleaseError("Expected only the Windows installer artifact")
    artifact = response["artifacts"][0]
    source = artifact["workflow_run"]
    if (artifact["name"] != ARTIFACT or type(artifact["id"]) is not int or artifact["id"] <= 0
            or type(source["id"]) is not int or source["id"] != run_id or source["head_sha"] != commit
            or source["head_branch"] != tag or source["repository_id"] != run["repository"]["id"]
            or source["head_repository_id"] != run["head_repository"]["id"]
            or artifact["expired"] is not False or release.actions_time(artifact["expires_at"]) <= datetime.now(UTC)
            or type(artifact["size_in_bytes"]) is not int or not 0 < artifact["size_in_bytes"] <= MAX_ARCHIVE
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", artifact["digest"])):
        raise release.ReleaseError("Unexpected, expired or incomplete Windows installer artifact")
    return artifact


def _download(release, artifact, archive):
    # Build the endpoint from the pinned repository and ID. Never follow an API-supplied command or URL.
    endpoint = f"repos/{release.REPO}/actions/artifacts/{artifact['id']}/zip"
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("TAURI_SIGNING_", "TAURI_PRIVATE_"))}
    subprocess.run(["gh", "api", endpoint], check=True, timeout=180, stdin=subprocess.DEVNULL,
                   stdout=archive, stderr=subprocess.DEVNULL,
                   env={**env, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1"})
    if archive.seek(0, os.SEEK_END) != artifact["size_in_bytes"]:
        raise release.ReleaseError("Windows installer ZIP size differs from GitHub")
    archive.seek(0)
    if "sha256:" + hashlib.file_digest(archive, "sha256").hexdigest() != artifact["digest"]:
        raise release.ReleaseError("Windows installer ZIP digest differs from GitHub")


def _extract(release, archive, directory, expected):
    with zipfile.ZipFile(archive) as package:
        entries = package.infolist()
        if len(entries) != 4 or {entry.orig_filename for entry in entries} != expected:
            raise release.ReleaseError("Unexpected or duplicate files in Windows installer ZIP")
        for entry in entries:
            limit = 2048 if entry.filename.endswith(".sig") else MAX_INSTALLER
            if (entry.filename != entry.orig_filename or not 0 < entry.file_size <= limit
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or entry.flag_bits & 1 or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
                    or entry.external_attr & 0x410):  # DOS directory or Windows reparse point
                raise release.ReleaseError("Unsafe or oversized entry in Windows installer ZIP")
            # Write only the exact flat names. Never restore archive permissions, symlinks or paths.
            with package.open(entry) as source, (directory / entry.filename).open("xb") as target:
                shutil.copyfileobj(source, target)
                if target.tell() != entry.file_size:
                    raise release.ReleaseError("Truncated file in Windows installer ZIP")


def stage_windows(release, run_id, commit, tag, destination):
    """Expose a new staging directory only after both version-bound signatures pass."""
    try:
        if (not isinstance(run_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id)
                or not isinstance(commit, str) or not release.SHA.fullmatch(commit)):
            raise release.ReleaseError("Expected a release run ID and full commit SHA")
        release.tag_version(tag)
        release.safe_path(destination)
        if destination.exists():
            raise release.ReleaseError("Windows installer staging directory already exists")
        version, key = release.committed_config(commit, tag)
        expected = set(release.sources(PLATFORM, version, True).values())
        artifact = _artifact(release, int(run_id), commit, tag)
        with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
            staged = Path(temp) / "windows"
            staged.mkdir()
            with tempfile.TemporaryFile(dir=temp) as archive:
                _download(release, artifact, archive)
                _extract(release, archive, staged, expected)
            release.require_files(staged, expected)
            release.verify_packages(staged, version, key, platform=PLATFORM)
            release.safe_path(destination)
            if destination.exists():
                raise release.ReleaseError("Windows installer staging directory already exists")
            staged.rename(destination)
    except (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, EOFError, RuntimeError,
            OverflowError, subprocess.SubprocessError, zipfile.BadZipFile, zipfile.LargeZipFile, struct.error, zlib.error):
        raise release.ReleaseError("Unable to download or validate the Windows release artifact") from None
