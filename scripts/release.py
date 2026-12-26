#!/usr/bin/env python3
"""Commit and installer checks shared by the offline preflight and release CI."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tomllib


VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
SHA = re.compile(r"[0-9a-f]{40}")
MANIFESTS = ("package.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json")
INSTALLERS = {
    "macos-arm64": {"dmg/{base}_aarch64.dmg": "nai-local-studio-macos-arm64.dmg"},
    "windows-x64": {
        "nsis/{base}_x64-setup.exe": "nai-local-studio-windows-x64-setup.exe",
        "msi/{base}_x64_en-US.msi": "nai-local-studio-windows-x64.msi",
    },
}
ASSETS = sorted(name for platform in INSTALLERS.values() for name in platform.values())
SUMS = "SHA256SUMS"


class ReleaseError(Exception):
    pass


def git(*args, allow_no_match=False):
    result = subprocess.run(
        ["git", *args], capture_output=True,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_OPTIONAL_LOCKS": "0"},
    )
    if result.returncode != 0 and not (allow_no_match and result.returncode == 1):
        raise ReleaseError(f"Local git {args[0]} failed")
    return result


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return result


def read_manifest(commit, path):
    try:
        text = git("cat-file", "blob", f"{commit}:{path}").stdout.decode("utf-8")
        return json.loads(text, object_pairs_hook=unique_keys) if path.endswith(".json") else tomllib.loads(text)
    except (ReleaseError, ValueError):
        # Do not print parser context or matched content from a potentially sensitive file.
        raise ReleaseError(f"Missing or invalid committed manifest: {path}") from None


def check_version(version):
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ReleaseError("Expected a stable X.Y.Z version (no leading zeros, suffixes or metadata)")
    # Windows WiX ProductVersion bounds apply to every cross-platform release.
    if any(len(part) > 5 or int(part) > limit for part, limit in zip(version.split("."), (255, 255, 65535))):
        raise ReleaseError("Version is outside the Windows MSI limits (255.255.65535)")
    return version


def tag_version(tag):
    if not tag.startswith("v"):
        raise ReleaseError("Expected release tag vX.Y.Z")
    return check_version(tag[1:])


def committed_version(commit, tag=None):
    expected = tag_version(tag) if tag is not None else None
    package, cargo, lock, tauri = (read_manifest(commit, path) for path in MANIFESTS)
    try:
        crate = cargo["package"]
        local_entries = [p for p in lock["package"] if p["name"] == crate["name"] and "source" not in p]
        if len(local_entries) != 1:
            raise ReleaseError("Cargo.lock must have exactly one local entry for the Cargo.toml package")
        values = (package["version"], crate["version"], local_entries[0]["version"], tauri["version"])
    except (KeyError, TypeError):
        raise ReleaseError("Missing or invalid package/version fields in committed manifests") from None
    version = expected if expected is not None else check_version(values[0])
    mismatches = [path for path, value in zip(MANIFESTS, values) if value != version]
    if mismatches:
        raise ReleaseError(f"Version mismatch for v{version}: {', '.join(mismatches)}")
    return version


def sensitive_path(path):
    parts = path.lower().split(b"/")
    if any(part.endswith(b".sqlite.archive-recovery") for part in parts):
        return True  # Emergency spool files may contain received images and private recipes.
    name = parts[-1]
    return name in (b"handoff.md", b".env") or name.startswith(b".env.") or name.endswith(
        (b".sqlite", b".sqlite3", b".db", b".sqlite-wal", b".sqlite-shm", b".sqlite.lock")
    )


def check_sensitive(commit):
    for scope, command in (
        ("index", ("ls-files", "-z")), ("target commit", ("ls-tree", "-r", "--name-only", "-z", commit)),
    ):
        if any(sensitive_path(path) for path in git(*command).stdout.split(b"\0")):
            raise ReleaseError(f"Sensitive/local files are tracked in the {scope}")
    for scope, opts, revision in (("worktree", [], []), ("index", ["--cached"], []), ("target commit", [], [commit])):
        result = git(
            "grep", *opts, "-q", "-I", "-E", "-e", "pst-[A-Za-z0-9_-]{20,}", *revision, "--", ".",
            ":(exclude)src/__tests__/**", ":(exclude)src-tauri/tests/**", allow_no_match=True,
        )
        if result.returncode == 0:
            raise ReleaseError(f"NovelAI Persistent API Token detected in the {scope} (pst-<REDACTED>)")


def checked_out_commit():
    return git("rev-parse", "--verify", "HEAD^{commit}").stdout.decode("ascii").strip()


def event_tag():
    if os.environ.get("GITHUB_REF_TYPE") == "tag":
        ref = os.environ.get("GITHUB_REF", "")
        if not ref.startswith("refs/tags/"):
            raise ReleaseError("Missing GitHub tag ref")
        return ref.removeprefix("refs/tags/")
    return None


def require_files(directory, names):
    if directory.is_symlink() or not directory.is_dir() or {p.name for p in directory.iterdir()} != set(names):
        raise ReleaseError(f"Unexpected or incomplete asset set: {directory}")
    for name in names:
        require_asset(directory / name)


def require_asset(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size == 0:
        raise ReleaseError(f"Missing, empty or non-regular installer asset: {path}")


def stage(platform, bundle, destination, version):
    sources = {bundle / template.format(base=f"NAI Local Studio_{version}"): name
               for template, name in INSTALLERS[platform].items()}
    for path in sources:
        require_asset(path)
    destination.mkdir()
    for path, name in sources.items():
        shutil.copyfile(path, destination / name)


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def manifest(digests):
    return "".join(f"{digests[name]}  {name}\n" for name in ASSETS).encode("ascii")


def assemble(macos, windows, destination):
    inputs = {"macos-arm64": macos, "windows-x64": windows}
    for platform, directory in inputs.items():
        require_files(directory, INSTALLERS[platform].values())
    destination.mkdir()
    for platform, directory in inputs.items():
        for name in INSTALLERS[platform].values():
            shutil.copyfile(directory / name, destination / name)
    (destination / SUMS).write_bytes(manifest({name: sha256(destination / name) for name in ASSETS}))


def gh(*args):
    return subprocess.run(["gh", *args], check=True, stdout=subprocess.PIPE, encoding="utf-8").stdout


def remote_commit(repo, tag):
    obj = json.loads(gh("api", f"repos/{repo}/git/ref/tags/{tag}"))["object"]
    seen = set()
    while SHA.fullmatch(obj["sha"]) and obj["sha"] not in seen:
        if obj["type"] == "commit":
            return obj["sha"]
        if obj["type"] != "tag":
            break
        seen.add(obj["sha"])
        obj = json.loads(gh("api", f"repos/{repo}/git/tags/{obj['sha']}"))["object"]
    raise ReleaseError("Remote release tag does not resolve to a commit")


def releases_for_tag(repo, tag):
    pages = json.loads(gh("api", f"repos/{repo}/releases?per_page=100", "--paginate", "--slurp"))
    return [item for page in pages for item in page if item["tag_name"] == tag]


def publish(repo, tag, commit, directory):
    tag_version(tag)
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo) or not SHA.fullmatch(commit):
        raise ReleaseError("Invalid GitHub repository or source commit")
    names = [*ASSETS, SUMS]
    require_files(directory, names)
    digests = {name: sha256(directory / name) for name in names}
    if (directory / SUMS).read_bytes() != manifest(digests):
        raise ReleaseError("Installer contents do not match SHA256SUMS")
    if releases_for_tag(repo, tag):
        raise ReleaseError("Release or draft already exists; refusing to overwrite it")
    if remote_commit(repo, tag) != commit:
        raise ReleaseError("GitHub tag does not point to the installer source commit")

    # gh uploads all four assets to a draft and does not publish it on error.
    # A failed upload leaves a draft for an operator to inspect; retries never clobber it.
    url = gh("release", "create", tag, "--repo", repo, "--verify-tag", "--draft", "--generate-notes", "--target", commit,
             "--title", f"NAI Local Studio {tag}", *(str((directory / name).resolve()) for name in names)).strip()
    drafts = releases_for_tag(repo, tag)
    if len(drafts) != 1 or not drafts[0]["draft"] or drafts[0]["html_url"] != url:
        raise ReleaseError("Could not uniquely identify the newly created draft; refusing to publish")
    endpoint = f"repos/{repo}/releases/{int(drafts[0]['id'])}"
    draft = json.loads(gh("api", endpoint))
    expected = {(name, (directory / name).stat().st_size, f"sha256:{digests[name]}", "uploaded") for name in names}
    actual = [(asset["name"], asset["size"], asset.get("digest"), asset["state"]) for asset in draft["assets"]]
    if not draft["draft"] or draft["tag_name"] != tag or len(actual) != len(names) or set(actual) != expected:
        raise ReleaseError("Draft assets are incomplete or differ from verified installers; refusing to publish")
    if remote_commit(repo, tag) != commit:
        raise ReleaseError("GitHub tag moved while uploading; draft will not be published")
    # Promote by numeric ID, never accidentally edit a different release by tag.
    result = json.loads(gh("api", "-X", "PATCH", endpoint, "-F", "draft=false"))
    if result["draft"] or result["tag_name"] != tag:
        raise ReleaseError("GitHub did not confirm publishing the verified draft")
    print(result["html_url"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    tasks = parser.add_subparsers(dest="task", required=True)
    preflight = tasks.add_parser("preflight")
    preflight.add_argument("commit")
    preflight.add_argument("--tag")
    tasks.add_parser("check")
    staging = tasks.add_parser("stage")
    staging.add_argument("platform", choices=INSTALLERS)
    staging.add_argument("bundle", type=Path)
    staging.add_argument("destination", type=Path)
    collect = tasks.add_parser("assemble")
    for field in ("macos", "windows", "destination"):
        collect.add_argument(field, type=Path)
    tasks.add_parser("publish").add_argument("directory", type=Path)
    args = parser.parse_args()

    if args.task == "preflight":
        if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", args.commit):
            raise ReleaseError("Expected a full Git commit SHA")
        check_sensitive(args.commit)
        if args.tag is not None:
            committed_version(args.commit, args.tag)
    elif args.task == "assemble":
        assemble(args.macos, args.windows, args.destination)
    else:
        commit, tag = checked_out_commit(), event_tag()
        version = committed_version(commit, tag)
        if args.task == "check":
            print(f"Verified v{version} at {commit}")
        elif args.task == "stage":
            stage(args.platform, args.bundle, args.destination, version)
        elif args.task == "publish":
            if tag is None or os.environ.get("GITHUB_EVENT_NAME") != "push":
                raise ReleaseError("Only GitHub tag pushes publish releases")
            publish(os.environ["GITHUB_REPOSITORY"], tag, commit, args.directory)


if __name__ == "__main__":
    try:
        main()
    except (ReleaseError, OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        # Unexpected parser/API errors get no raw response or credential-bearing command output.
        detail = str(error) if isinstance(error, ReleaseError) else type(error).__name__
        sys.exit(f"Error: {detail}")
