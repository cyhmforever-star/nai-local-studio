#!/usr/bin/env bash
# Push main first. Tag only its already-green, immutable commit on the official repository.
set -euo pipefail
unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD TAURI_SIGNING_PRIVATE_KEY_PATH
unset TAURI_PRIVATE_KEY TAURI_PRIVATE_KEY_PASSWORD TAURI_PRIVATE_KEY_PATH
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
export GH_HOST=github.com GH_PROMPT_DISABLED=1
github_repo=cyhmforever-star/nai-local-studio

dry_run=0
allow_dirty=0
branch=main
tag=''
trigger=0

usage() {
  cat <<'EOF'
Usage: ./scripts/publish-github.sh [options]

  --dry-run, -n          Offline local checks and preview only; no remote probe or gh required
  --branch <name>        Local branch to push to the existing origin (default: main)
  --tag <vX.Y.Z>         Tag main only after the same commit passed both hosted CI jobs (requires gh)
  --trigger-release      Dispatch a build-only release.yml run on the branch (requires gh)
  --allow-dirty          Allow tracked changes; checks/push still use the committed branch SHA
  --help, -h             Show this help message

Requires Python 3.11+ (set PYTHON=/path/to/python if needed) and Git.
EOF
}

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run|-n) dry_run=1; shift ;;
    --branch) [[ $# -ge 2 && -n "$2" ]] || fail 'Missing branch name'; branch=$2; shift 2 ;;
    --tag)
      [[ $# -ge 2 && -z "$tag" && "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Expected one release tag vX.Y.Z'
      tag=$2; shift 2 ;;
    --trigger-release) trigger=1; shift ;;
    --allow-dirty) allow_dirty=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) fail 'Unknown argument (see --help)' ;;
  esac
done

run_cmd() {
  [[ "$dry_run" -eq 0 ]] || printf '[dry-run] '
  printf '+ '
  printf '%q ' "$@"
  printf '\n'
  if [[ "$dry_run" -eq 0 ]]; then "$@"; fi
}

cd "$(git rev-parse --show-toplevel)"
[[ -z "$tag" || "$branch" == main ]] || fail 'Release tags require main'
branch_ref="refs/heads/$branch"
git check-ref-format "$branch_ref" || fail 'Invalid branch name'
commit=$(git rev-parse --verify --quiet "$branch_ref^{commit}") || fail 'Target local branch does not exist'

python=''
if [[ -n "${PYTHON:-}" ]]; then candidates=("$PYTHON"); else candidates=(python3 python3.14 python3.13 python3.12 python3.11 python); fi
for candidate in "${candidates[@]}"; do
  if "$candidate" -B -c 'import tomllib' >/dev/null 2>&1; then python=$candidate; break; fi
done
[[ -n "$python" ]] || fail 'Python 3.11+ is required; set PYTHON to its executable'
preflight=(preflight "$commit")
if [[ -n "$tag" ]]; then preflight+=(--tag "$tag"); fi
"$python" -B scripts/release.py "${preflight[@]}"

# Disable optional index writes and external fsmonitor invocation even on a dirty tree.
if [[ "$allow_dirty" -eq 0 ]]; then
  tracked=$(git -c core.fsmonitor=false status --porcelain --untracked-files=no) || fail 'Could not verify worktree status'
  [[ -z "$tracked" ]] || fail 'Tracked uncommitted changes; commit or stash them first (or pass --allow-dirty)'
fi

local_tag=''
remote_tag=''
if [[ -n "$tag" ]]; then
  tag_ref="refs/tags/$tag"
  # for-each-ref exits successfully for absent refs, but propagates repository errors.
  refs=$(git for-each-ref --format='%(objectname) %(refname)' "$tag_ref")
  while read -r object ref; do
    if [[ "$ref" == "$tag_ref" ]]; then local_tag=$object; fi
  done <<< "$refs"
  if [[ -n "$local_tag" && "$(git rev-parse --verify --quiet "$local_tag^{commit}")" != "$commit" ]]; then
    fail 'Local release tag points to a different commit (or is not a commit tag)'
  fi
fi

push_url=origin
if [[ "$dry_run" -eq 0 ]]; then
  # ls-remote origin would use the fetch URL, not a possibly distinct push URL.
  push_url=$(git remote get-url --push --all origin 2>/dev/null) || fail 'Configure an existing origin first'
  [[ -n "$push_url" && "$push_url" != *$'\n'* ]] || fail 'origin must have exactly one push URL'
  case "${push_url%.git}" in
    "https://github.com/$github_repo"|"git@github.com:$github_repo"|"ssh://git@github.com/$github_repo") ;;
    *) fail 'origin must point at the official GitHub repository without embedded credentials' ;;
  esac

  if [[ -n "$tag" ]]; then
    listing=$(git ls-remote --tags -- "$push_url" "$tag_ref" "$tag_ref^{}" 2>/dev/null) ||
      fail 'Could not verify remote release tag; no changes made'
    peeled=''
    while IFS=$'\t' read -r object ref; do
      [[ -z "$ref" || "$object" =~ ^[0-9a-f]{40}$ ]] || fail 'Unexpected remote tag response'
      case "$ref" in
        "$tag_ref") [[ -z "$remote_tag" ]] || fail 'Duplicate remote tag'; remote_tag=$object ;;
        "$tag_ref^{}") [[ -z "$peeled" ]] || fail 'Duplicate peeled tag'; peeled=$object ;;
        '') [[ -z "$object" ]] || fail 'Unexpected remote tag response' ;;
        *) fail 'Unexpected remote tag response' ;;
      esac
    done <<< "$listing"
    if [[ -n "$peeled" && -z "$remote_tag" ]]; then fail 'Unexpected remote tag response'; fi
    if [[ -n "$remote_tag" && "${peeled:-$remote_tag}" != "$commit" ]]; then
      fail 'Remote release tag points to a different commit; no changes made'
    fi
  fi

  if [[ "$trigger" -eq 1 || ( -n "$tag" && -z "$remote_tag" ) ]]; then
    command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1 ||
      fail 'Release checks and cloud dispatch require authenticated GitHub CLI (gh)'
  fi
  if [[ -n "$tag" && -z "$remote_tag" ]]; then
    # Never create even a local tag before checking remote main, both jobs and release ordering.
    "$python" -B scripts/release.py pretag "$commit" "$tag"
  fi
elif [[ -n "$tag" ]]; then
  echo '[dry-run] Remote tag not queried; real mode also requires official main and successful dual-platform CI.'
fi

echo "==> Verified branch commit: $commit"
push=(git push --atomic --no-force --no-follow-tags --recurse-submodules=no -- "$push_url" "$commit:$branch_ref")
if [[ -n "$tag" && -z "$remote_tag" ]]; then
  if [[ -z "$local_tag" ]]; then
    run_cmd git tag -a -m "NAI Local Studio $tag" "$tag" "$commit"
  fi
  if [[ "$dry_run" -eq 0 ]]; then
    local_tag=$(git rev-parse --verify "$tag_ref")
    [[ "$(git rev-parse --verify "$local_tag^{commit}")" == "$commit" ]] || fail 'Local tag changed during preflight'
  fi
  # Pin the tag object just as the branch commit is pinned. Never rewrite an existing tag.
  push+=("${local_tag:-$tag_ref}:$tag_ref")
elif [[ -n "$remote_tag" ]]; then
  echo '==> Remote tag already identifies this commit; leaving it unchanged.'
fi
run_cmd "${push[@]}"

if [[ "$trigger" -eq 1 ]]; then
  run_cmd gh workflow run release.yml --repo "$github_repo" --ref "$branch"
fi