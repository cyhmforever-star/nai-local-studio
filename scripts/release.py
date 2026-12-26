#!/usr/bin/env python3
"""Committed release policy, Tauri updater verification and draft-only GitHub uploads."""

import argparse
import base64
from dataclasses import dataclass
from datetime import UTC, date, datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tomllib


REPO = "cyhmforever-star/nai-local-studio"
RELEASES = f"https://github.com/{REPO}/releases"
# Pin the public minisign box as well as reading it from the tagged configuration.
# A key rotation requires an explicit review of both the publisher and old clients.
PUBLIC_KEY_SHA256 = "6ae005a545b0e2fa50dc884a2b7fe5063ff0946170654e13009dc96af24dc729"
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
SHA = re.compile(r"[0-9a-f]{40}")
MANIFESTS = ("package.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json")
DMG = "nai-local-studio-macos-arm64.dmg"
APP = "nai-local-studio-macos-arm64.app.tar.gz"
NSIS = "nai-local-studio-windows-x64-setup.exe"
MSI = "nai-local-studio-windows-x64.msi"
INSTALLERS = {
    "macos-arm64": {"dmg/{base}_aarch64.dmg": DMG},
    "windows-x64": {"nsis/{base}_x64-setup.exe": NSIS, "msi/{base}_x64_en-US.msi": MSI},
}
UPDATES = {"darwin-aarch64": APP, "windows-x86_64": NSIS, "windows-x86_64-msi": MSI}
LATEST = "latest.json"
SUMS = "SHA256SUMS"
ASSETS = sorted([DMG, *UPDATES.values(), *(name + ".sig" for name in UPDATES.values()), LATEST])


class ReleaseError(Exception):
    pass


@dataclass(frozen=True)
class Release:
    version: str
    pubkey: str
    notes: str
    pub_date: str


def git(*args, allow_no_match=False, stdin=None):
    result = subprocess.run(
        ["git", *args], capture_output=True, input=stdin,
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


def blob(commit, path):
    return git("cat-file", "blob", f"{commit}:{path}").stdout.decode("utf-8")


def read_manifest(commit, path):
    try:
        text = blob(commit, path)
        return json.loads(text, object_pairs_hook=unique_keys) if path.endswith(".json") else tomllib.loads(text)
    except (ReleaseError, ValueError):
        raise ReleaseError(f"Missing or invalid committed manifest: {path}") from None


def check_version(version):
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ReleaseError("Expected a stable X.Y.Z version (no leading zeros, suffixes or metadata)")
    if any(len(part) > 5 or int(part) > limit for part, limit in zip(version.split("."), (255, 255, 65535))):
        raise ReleaseError("Version is outside the Windows MSI limits (255.255.65535)")
    return version


def tag_version(tag):
    if not isinstance(tag, str) or not tag.startswith("v"):
        raise ReleaseError("Expected release tag vX.Y.Z")
    return check_version(tag[1:])


def committed_config(commit, tag=None):
    expected = tag_version(tag) if tag is not None else None
    package, cargo, lock, tauri = (read_manifest(commit, path) for path in MANIFESTS)
    try:
        crate = cargo["package"]
        local_entries = [p for p in lock["package"] if p["name"] == crate["name"] and "source" not in p]
        if len(local_entries) != 1:
            raise ReleaseError("Cargo.lock must have exactly one local entry for the Cargo.toml package")
        values = (package["version"], crate["version"], local_entries[0]["version"], tauri["version"])
        version = expected if expected is not None else check_version(values[0])
        mismatches = [path for path, value in zip(MANIFESTS, values) if value != version]
        if mismatches:
            raise ReleaseError(f"Version mismatch for v{version}: {', '.join(mismatches)}")
        updater = tauri["plugins"]["updater"]
        key = updater["pubkey"]
        box = base64.b64decode(key, validate=True)
        if (tauri["productName"] != "NAI Local Studio" or tauri["bundle"]["createUpdaterArtifacts"] is not True
                or tauri["build"].get("beforeBundleCommand") is not None
                or updater["requireSignedVersion"] is not True
                or updater["endpoints"] != [f"{RELEASES}/latest/download/latest.json"]
                or base64.b64encode(box).decode("ascii") != key or hashlib.sha256(box).hexdigest() != PUBLIC_KEY_SHA256):
            raise ReleaseError("Unexpected Tauri updater policy, public key or bundle hook")
        return version, key
    except (KeyError, TypeError, ValueError, AttributeError):
        raise ReleaseError("Missing or invalid package/version or updater configuration in committed manifests") from None


def release_notes(text, version):
    sections = re.split(r"(?m)^##[ \t]+", text.replace("\r\n", "\n"))[1:]
    matches = [section for section in sections if section.split(maxsplit=1)[:1] == [version]]
    if len(matches) != 1:
        raise ReleaseError("Expected exactly one CHANGELOG.md section for the tagged version")
    title, _, body = matches[0].partition("\n")
    heading = re.fullmatch(re.escape(version) + r" · ([0-9]{4}-[0-9]{2}-[0-9]{2})", title)
    notes = body.strip()
    if not heading or not re.search(r"[\u4e00-\u9fff]", notes) or len(notes) > 32000 or re.search(r"[\x00-\x08\x0b-\x1f]", notes):
        raise ReleaseError("Invalid or empty Chinese release notes in CHANGELOG.md")
    date.fromisoformat(heading[1])
    return notes


def committed_release(commit, tag):
    version, key = committed_config(commit, tag)
    notes = release_notes(blob(commit, "CHANGELOG.md"), version)
    # A stable UTC timestamp allows an independent, byte-for-byte regeneration before upload.
    timestamp = int(git("show", "-s", "--format=%ct", commit).stdout)
    pub_date = datetime.fromtimestamp(timestamp, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    return Release(version, key, notes, pub_date)


def sensitive_path(path):
    parts = path.lower().split(b"/")
    if any(part.endswith(b".sqlite.archive-recovery") or part in (b".ssh", b".gnupg", b".tauri") for part in parts):
        return True
    name = parts[-1]
    return (name in (b"handoff.md", b".env", b"id_rsa", b"id_ed25519", b"id_ecdsa", b"minisign.key")
            or name.startswith((b".env.", b"tauri_signing_private_key", b"tauri_private_key"))
            or b".key." in name or name.endswith(
                (b".sqlite", b".sqlite3", b".db", b".sqlite-wal", b".sqlite-shm", b".sqlite.lock",
                 b".key", b".pem", b".p8", b".p12", b".pfx", b".jks", b".keystore", b".priv", b".pkcs8", b".sk")))


def history_contents(commit):
    # Walk every parent, including trees discarded in merges. Never trust a local
    # remote-tracking ref to tell us which objects are already public.
    revisions = git("rev-list", commit).stdout.decode("ascii").splitlines()
    if not revisions or revisions[0] != commit:
        raise ReleaseError("Expected a locally available Git commit")
    objects = {}
    for revision in revisions:
        scope = "target commit" if revision == commit else "commit history"
        objects[revision.encode()] = ("commit message", False)
        for entry in git("ls-tree", "-rz", revision).stdout.split(b"\0"):
            if not entry:
                continue
            info, path = entry.split(b"\t", 1)
            if sensitive_path(path):
                raise ReleaseError(f"Sensitive/local files are tracked in the {scope}")
            yield scope, False, path
            _, kind, oid = info.split()
            if kind == b"blob":
                test = path.startswith((b"src/__tests__/", b"src-tauri/tests/"))
                if oid not in objects or (objects[oid][1] and not test):
                    objects[oid] = (scope, test)

    # Read each object once, including binary blobs and symlink text (never follow
    # links). Unlike git grep, --batch explicitly reports missing historical blobs.
    data = io.BytesIO(git("cat-file", "--batch", stdin=b"\n".join(objects) + b"\n").stdout)
    for oid, (scope, test) in objects.items():
        header = data.readline().split()
        if len(header) != 3 or header[0] != oid or header[1] not in (b"commit", b"blob"):
            raise ReleaseError("Incomplete local Git history; refusing to push")
        content = data.read(int(header[2]))
        if data.read(1) != b"\n":
            raise ReleaseError("Truncated Git object; refusing to push")
        yield scope, test, content


def signing_markers():
    # Include tests in key scans. Match both raw minisign boxes and Tauri's base64 wrapping.
    markers = ["-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----", "RWRTY0Iy[A-Za-z0-9+/]{120,}",
               r"TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)?[[:space:]]*=[[:space:]]*['\"]?[^$'\"[:space:]]"]
    for tool in ("rsign", "minisign"):
        for qualifier in ("encrypted ", ""):
            header = f"untrusted comment: {tool} {qualifier}secret key"
            markers.extend((header, base64.b64encode(header.encode()).decode().rstrip("=")[:-1]))
    return "|".join(markers)


SIGNING = signing_markers()
TOKEN = "pst-[A-Za-z0-9_-]{20,}"
KEY_PATTERN = re.compile(SIGNING.replace("[:space:]", r"\s").encode())
TOKEN_PATTERN = re.compile(TOKEN.encode())


def check_content(scope, test, content):
    if KEY_PATTERN.search(content):
        raise ReleaseError(f"Potential signing secret detected in the {scope} (redacted)")
    for match in TOKEN_PATTERN.finditer(content):
        # Only marked fixtures and the sequential dummy in the test trees are exempt.
        if test and (re.fullmatch(rb"pst-(?:[a-z0-9]+-)*(?:test|fixture)(?:-[a-z0-9]+)+", match[0])
                     or len(match[0]) == 44 and b"0123456789" in match[0]):
            continue
        raise ReleaseError(f"NovelAI Persistent API Token detected in the {scope} (pst-<REDACTED>)")


def check_sensitive(commit):
    if git("rev-parse", "--is-shallow-repository").stdout.strip() != b"false":
        raise ReleaseError("Push and signing checks require a non-shallow repository")
    if any(sensitive_path(path) for path in git("ls-files", "-z").stdout.split(b"\0")):
        raise ReleaseError("Sensitive/local files are tracked in the index")
    for scope, opts in (("worktree", []), ("index", ["--cached"])):
        grep = ("grep", *opts, "-q", "-a", "-E", "-e")
        if git(*grep, SIGNING, "--", ".", allow_no_match=True).returncode == 0:
            raise ReleaseError(f"Potential signing secret detected in the {scope} (redacted)")
        result = git(*grep, TOKEN, "--", ".",
                     ":(exclude)src/__tests__/**", ":(exclude)src-tauri/tests/**", allow_no_match=True)
        if result.returncode == 0:
            raise ReleaseError(f"NovelAI Persistent API Token detected in the {scope} (pst-<REDACTED>)")
    for scope, test, content in history_contents(commit):
        check_content(scope, test, content)


def local_tag(commit, tag, *, optional=False):
    tag_version(tag)
    ref = f"refs/tags/{tag}"
    refs = git("for-each-ref", "--format=%(refname) %(objectname)", ref).stdout.splitlines()
    oid = dict(line.split() for line in refs).get(ref.encode(), b"").decode("ascii")
    if optional and not oid:
        return None, None
    if not oid or git("cat-file", "-t", oid).stdout.strip() != b"tag":
        raise ReleaseError("Expected a local annotated release tag")
    # Read by immutable ID, without replacements. Include the tagger, message and any signature.
    raw = git("cat-file", "tag", oid).stdout
    check_content("release tag", False, raw)
    prefix = f"object {commit}\ntype commit\ntag {tag}\n".encode()
    if not raw.startswith(prefix):
        raise ReleaseError("Release tag must have the expected name and point directly to the release commit")
    header, separator, _ = raw[len(prefix):].partition(b"\n\n")
    tagger = re.fullmatch(rb"tagger [^<>\0\n]+ <[^<>\0\n]+> ([1-9][0-9]{0,11}) [+-](?:[01][0-9]|2[0-3])[0-5][0-9]", header)
    if separator and tagger:
        try:
            return oid, datetime.fromtimestamp(int(tagger[1]), UTC)
        except (ValueError, OverflowError, OSError):
            pass
    raise ReleaseError("Missing or invalid Git tagger or timestamp")


def checked_out_commit():
    return git("rev-parse", "--verify", "HEAD^{commit}").stdout.decode("ascii").strip()


def push_tag(commit):
    ref = os.environ.get("GITHUB_REF", "")
    if (os.environ.get("GITHUB_EVENT_NAME") != "push" or os.environ.get("GITHUB_REF_TYPE") != "tag"
            or not ref.startswith("refs/tags/") or os.environ.get("GITHUB_REPOSITORY") != REPO
            or not SHA.fullmatch(commit) or os.environ.get("GITHUB_SHA") != commit):
        raise ReleaseError("Only GitHub tag pushes at the verified official repository commit may release")
    tag = ref.removeprefix("refs/tags/")
    tag_version(tag)
    return tag


def safe_path(path):
    if ".." in path.parts or any(p.is_symlink() or (hasattr(p, "is_junction") and p.is_junction())
                                 for p in (path, *path.parents)):
        raise ReleaseError("Unsafe asset path or symbolic link")


def require_files(directory, names):
    safe_path(directory)
    if not directory.is_dir() or {p.name for p in directory.iterdir()} != set(names):
        raise ReleaseError("Unexpected or incomplete asset set")
    for name in names:
        require_asset(directory / name)


def require_asset(path):
    safe_path(path)
    if not path.is_file() or (stat := path.stat()).st_size == 0 or stat.st_nlink != 1:
        raise ReleaseError("Missing, empty or non-regular installer asset")
    if (path.name.endswith(".sig") and stat.st_size > 2048
            or path.name in (LATEST, SUMS) and stat.st_size > 256 * 1024):
        raise ReleaseError("Oversized updater metadata")
    # Catch obvious format swaps, including the manually installed (unsigned) DMG.
    headers = {".exe": b"MZ", ".msi": bytes.fromhex("d0cf11e0a1b11ae1"), ".gz": b"\x1f\x8b\x08", ".dmg": b"koly"}
    if path.suffix in headers:
        magic = headers[path.suffix]
        with path.open("rb") as file:
            if path.suffix == ".dmg" and stat.st_size > 512:
                file.seek(-512, os.SEEK_END)
            if file.read(len(magic)) != magic or (path.suffix == ".dmg" and stat.st_size <= 512):
                raise ReleaseError("Wrong installer format")


def sources(platform, version, signed):
    names = {template.format(base=f"NAI Local Studio_{version}"): name
             for template, name in INSTALLERS[platform].items()}
    if signed:
        if platform == "macos-arm64":
            names["macos/NAI Local Studio.app.tar.gz"] = APP
        names.update({path + ".sig": name + ".sig" for path, name in names.items() if name in UPDATES.values()})
    return names


def stage(platform, bundle, destination, version, *, signed):
    files = sources(platform, check_version(version), signed)
    for path in files:
        require_asset(bundle / path)
    safe_path(destination)
    destination.mkdir()
    for path, name in files.items():
        shutil.copyfile(bundle / path, destination / name)


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def manifest(digests):
    return "".join(f"{digests[name]}  {name}\n" for name in ASSETS).encode("ascii")


def verify_packages(directory, version, pubkey, platform=None):
    labels = [platform] if platform else INSTALLERS
    originals = {name: Path(path).name for label in labels
                 for path, name in sources(label, version, True).items() if name in UPDATES.values()}
    files, signatures = [], {}
    for name, original in originals.items():
        signature = (directory / (name + ".sig")).read_bytes().decode("ascii")
        files.append({"path": str(directory / name), "original": original, "signature": signature})
        signatures[name] = signature
    payload = {"pubkey": pubkey, "version": version, "files": files, "scope": platform or "release"}
    # Use only native Node crypto. Do not forward the publisher's token or NODE_OPTIONS.
    result = subprocess.run(["node", Path(__file__).with_name("verify-updater.mjs")],
                            input=json.dumps(payload).encode(), capture_output=True,
                            env={k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "WINDIR")})
    if result.returncode:
        raise ReleaseError("Invalid Tauri updater signature, signing key, file name or signed version")
    return signatures


def verified_latest(directory, release):
    signatures = verify_packages(directory, release.version, release.pubkey)
    platforms = {target: {"url": f"{RELEASES}/download/v{release.version}/{name}", "signature": signatures[name]}
                 for target, name in UPDATES.items()}
    latest = {"version": release.version, "notes": release.notes, "pub_date": release.pub_date, "platforms": platforms}
    return (json.dumps(latest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def assemble(macos, windows, destination, release):
    inputs = {"macos-arm64": macos, "windows-x64": windows}
    for platform, directory in inputs.items():
        require_files(directory, sources(platform, release.version, True).values())
    safe_path(destination)
    destination.mkdir()
    for platform, directory in inputs.items():
        for name in sources(platform, release.version, True).values():
            shutil.copyfile(directory / name, destination / name)
    (destination / LATEST).write_bytes(verified_latest(destination, release))
    (destination / SUMS).write_bytes(manifest({name: sha256(destination / name) for name in ASSETS}))


def gh(*args, stdin=None):
    return subprocess.run(["gh", *args], check=True, capture_output=True, encoding="utf-8", input=stdin,
                          env={**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1"}).stdout


def api(path="", *args):
    endpoint = f"repos/{REPO}" + (f"/{path}" if path else "")
    return json.loads(gh("api", endpoint, *args), object_pairs_hook=unique_keys)


def require_tag_ref(tag, oid):
    obj = api(f"git/ref/tags/{tag}")["object"]
    if not SHA.fullmatch(oid) or obj["type"] != "tag" or obj["sha"] != oid:
        raise ReleaseError("GitHub release tag is not the verified annotated tag")


def actions_time(value):
    # GitHub's UTC timestamps. Reject missing time zones, invalid dates and precision loss.
    if isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z", value):
        try:
            return datetime.fromisoformat(value)
        except ValueError:
            pass
    raise ReleaseError("Missing or invalid GitHub timestamp")


def release_created_at(commit):
    # Re-runs keep the same run ID and created_at, unlike run_started_at or updated_at.
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run_id):
        raise ReleaseError("Missing or invalid GITHUB_RUN_ID")
    run = api(f"actions/runs/{run_id}")
    if (type(run["id"]) is not int or str(run["id"]) != run_id or run["event"] != "push"
            or run["head_sha"] != commit or run["head_repository"]["full_name"] != REPO
            or run["path"] != ".github/workflows/release.yml"):
        raise ReleaseError("Unexpected release workflow run")
    return actions_time(run.get("created_at"))


def require_green_main(commit, cutoff):
    if not SHA.fullmatch(commit):
        raise ReleaseError("Invalid release commit")
    repo = api()
    if not isinstance(repo, dict) or repo.get("full_name") != REPO or repo.get("visibility") != "public":
        raise ReleaseError("Only the official public repository may release")
    main = api("git/ref/heads/main")["object"]
    if main["type"] != "commit" or main["sha"] != commit:
        raise ReleaseError("Push main separately and wait for CI on this exact commit before tagging")
    runs = api(f"actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={commit}&per_page=1")["workflow_runs"]
    if len(runs) != 1:
        raise ReleaseError("Missing CI run for main")
    run = runs[0]
    if (run["head_sha"] != commit or run["head_branch"] != "main" or run["event"] != "push"
            or run["head_repository"]["full_name"] != REPO or run["path"] != ".github/workflows/ci.yml"
            or run["status"] != "completed" or run["conclusion"] != "success" or type(run["id"]) is not int):
        raise ReleaseError("Latest main CI run did not succeed for this commit")
    response = api(f"actions/runs/{run['id']}/jobs?filter=latest&per_page=100")
    jobs = response["jobs"]
    expected = {"Verify (macos-15)", "Verify (windows-2025)"}
    if (response["total_count"] != len(jobs) or len(jobs) != len(expected) or {job["name"] for job in jobs} != expected
            or any(job["head_sha"] != commit or job["status"] != "completed" or job["conclusion"] != "success"
                   for job in jobs)):
        raise ReleaseError("Both macOS and Windows CI jobs must have succeeded")
    completed = max(actions_time(job.get("completed_at")) for job in jobs)
    if completed >= cutoff.replace(microsecond=0):
        raise ReleaseError("Both CI jobs must finish strictly before tagging and the original release run")
    return completed


def matching_releases(tag):
    # Check *all* stable releases, not only GitHub's user-selectable 'latest'.
    version = tuple(map(int, tag_version(tag).split(".")))
    pages = api("releases?per_page=100", "--paginate", "--slurp")
    if not isinstance(pages, list) or not pages or not all(isinstance(page, list) for page in pages):
        raise ReleaseError("Invalid GitHub release listing")
    matches = []
    for page in pages:
        for item in page:
            if type(item["draft"]) is not bool or type(item["prerelease"]) is not bool:
                raise ReleaseError("Invalid GitHub release state")
            if item["tag_name"] == tag:
                matches.append(item)
            elif item["draft"] is False and item["prerelease"] is False:
                other = check_version(item["tag_name"].removeprefix("v"))
                if tuple(map(int, other.split("."))) >= version:
                    raise ReleaseError("Refusing to replace latest with an older or equal version")
    return matches


def require_unreleased(tag):
    if matching_releases(tag):
        raise ReleaseError("Release or draft already exists; refusing to overwrite it")


def authorize(commit, tag, oid, tagged_at=None):
    require_unreleased(tag)
    created = release_created_at(commit)
    require_tag_ref(tag, oid)
    annotation = api(f"git/tags/{oid}")
    target = annotation["object"]
    if (annotation.get("sha") != oid or annotation.get("tag") != tag
            or target["type"] != "commit" or target["sha"] != commit):
        raise ReleaseError("Expected an annotated GitHub release tag directly on the source commit")
    tagger = annotation.get("tagger")
    timestamp = actions_time(tagger.get("date") if isinstance(tagger, dict) else None)
    if tagged_at is not None and tagged_at != timestamp:
        raise ReleaseError("GitHub tagger date does not match the scanned tag")
    # A tagger can set their clock, but cannot backdate a successful CI job on GitHub.
    cutoff = min(created, timestamp)
    require_green_main(commit, cutoff)
    return cutoff


def publish(repo, tag, commit, directory):
    tag_version(tag)
    if repo != REPO or not SHA.fullmatch(commit):
        raise ReleaseError("Invalid GitHub repository or source commit")
    release = committed_release(commit, tag)
    names = [*ASSETS, SUMS]
    require_files(directory, names)
    digests = {name: sha256(directory / name) for name in names}
    if (directory / SUMS).read_bytes() != manifest(digests):
        raise ReleaseError("Release contents do not match SHA256SUMS")
    # Rebuild from the tagged commit, independently verify all three signatures,
    # and require canonical bytes (also rejects duplicate keys and unknown fields).
    if (directory / LATEST).read_bytes() != verified_latest(directory, release):
        raise ReleaseError("Unexpected latest.json; refusing to upload")
    oid = os.environ.get("RELEASE_TAG_OID", "")
    cutoff = authorize(commit, tag, oid)
    expected = {(name, (directory / name).stat().st_size, f"sha256:{digests[name]}", "uploaded") for name in names}
    # Failed uploads intentionally leave a draft for inspection. Never use --clobber.
    url = gh("release", "create", tag, "--repo", repo, "--verify-tag", "--draft", "--target", commit,
             "--title", f"NAI Local Studio {tag}", "--notes-file", "-",
             *(str((directory / name).resolve()) for name in names), stdin=release.notes).strip()
    # Uploads may be slow. Recheck the live sources against the same immutable cutoff,
    # then fetch the exact draft as the last read before promotion by numeric ID.
    require_green_main(commit, cutoff)
    require_tag_ref(tag, oid)
    drafts = matching_releases(tag)
    if (len(drafts) != 1 or drafts[0]["draft"] is not True or drafts[0]["html_url"] != url
            or type(drafts[0]["id"]) is not int or drafts[0]["id"] <= 0):
        raise ReleaseError("Could not uniquely identify the newly created draft; refusing to publish")
    endpoint = f"repos/{repo}/releases/{drafts[0]['id']}"
    draft = api(f"releases/{drafts[0]['id']}")
    body = draft.get("body")
    if not isinstance(body, str) or body.replace("\r\n", "\n").rstrip("\n") != release.notes:
        raise ReleaseError("Draft release notes differ from the committed changelog; refusing to publish")
    actual = [(asset["name"], asset["size"], asset.get("digest"), asset["state"]) for asset in draft["assets"]]
    if (draft["id"] != drafts[0]["id"] or draft["draft"] is not True or draft["prerelease"] is not False
            or draft["tag_name"] != tag or len(actual) != len(names) or set(actual) != expected):
        raise ReleaseError("Draft assets are incomplete or differ from verified installers; refusing to publish")
    # Promote by numeric ID, never accidentally edit a different release by tag.
    result = json.loads(gh("api", "-X", "PATCH", endpoint, "-F", "draft=false", "-f", "make_latest=true"),
                        object_pairs_hook=unique_keys)
    if result["id"] != draft["id"] or result["draft"] is not False or result["tag_name"] != tag:
        raise ReleaseError("GitHub did not confirm publishing the verified draft")
    print(result["html_url"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    tasks = parser.add_subparsers(dest="task", required=True)
    preflight = tasks.add_parser("preflight")
    preflight.add_argument("commit")
    preflight.add_argument("--tag")
    pretag = tasks.add_parser("pretag")
    pretag.add_argument("commit")
    pretag.add_argument("tag")
    verify = tasks.add_parser("verify-tag")
    verify.add_argument("commit")
    verify.add_argument("tag")
    verify.add_argument("completed_at")
    verify.add_argument("previous_oid")
    tasks.add_parser("authorize")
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
            committed_release(args.commit, args.tag)
            oid, _ = local_tag(args.commit, args.tag, optional=True)
            if oid:
                sys.stdout.write(oid)  # No CRLF in Git Bash command substitution.
    elif args.task == "pretag":
        require_unreleased(args.tag)
        completed = require_green_main(args.commit, datetime.now(UTC))
        sys.stdout.write(completed.isoformat().replace("+00:00", "Z"))
    elif args.task == "verify-tag":
        oid, tagged_at = local_tag(args.commit, args.tag)
        if args.previous_oid and oid != args.previous_oid:
            raise ReleaseError("Local tag changed during preflight")
        if actions_time(args.completed_at) >= tagged_at:
            raise ReleaseError("Both CI jobs must finish strictly before the local tagger date")
        sys.stdout.write(oid)
    else:
        commit = checked_out_commit()
        if args.task in ("check", "stage"):
            tag = push_tag(commit) if os.environ.get("GITHUB_EVENT_NAME") == "push" else None
            version, key = committed_config(commit, tag)
            if args.task == "check":
                print(f"Verified v{version} at {commit}")
            else:
                stage(args.platform, args.bundle, args.destination, version, signed=tag is not None)
                if tag is not None:
                    verify_packages(args.destination, version, key, args.platform)
            return
        tag = push_tag(commit)
        if args.task == "authorize":
            check_sensitive(commit)
            committed_release(commit, tag)
            oid, tagged_at = local_tag(commit, tag)
            authorize(commit, tag, oid, tagged_at)
            print(oid)
        elif args.task == "assemble":
            assemble(args.macos, args.windows, args.destination, committed_release(commit, tag))
        elif args.task == "publish":
            publish(os.environ["GITHUB_REPOSITORY"], tag, commit, args.directory)


if __name__ == "__main__":
    try:
        main()
    except (ReleaseError, OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        # Unexpected parser/API errors get no raw response or credential-bearing command output.
        detail = str(error) if isinstance(error, ReleaseError) else type(error).__name__
        sys.exit(f"Error: {detail}")
