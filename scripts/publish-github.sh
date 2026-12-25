#!/usr/bin/env bash
# Safe, idempotent helper to verify repository hygiene, configure or validate
# the GitHub `origin` remote, push `main` (and optional `v*` release tag), and
# trigger `.github/workflows/release.yml` for cloud Windows (.exe/.msi) & macOS (.dmg) builds.

set -euo pipefail

DRY_RUN=0
ALLOW_DIRTY=0
VISIBILITY="--private"
REPO_SLUG=""
BRANCH="main"
RELEASE_TAG=""
TRIGGER_RELEASE=0

usage() {
  cat <<'EOF'
Usage: ./scripts/publish-github.sh [options]

Options:
  --dry-run, -n          Preview all checks and commands without mutating remotes, tags, or pushing
  --repo <owner/name>    GitHub repository slug if `origin` must be created (default: <gh-user>/nai-local-studio)
  --branch <name>        Branch to push (default: main)
  --tag <vX.Y.Z>         Create (if absent) and push an annotated v* release tag (triggers GitHub Release)
  --trigger-release      Dispatch `.github/workflows/release.yml` on <branch> to build Windows .exe/.msi artifacts
  --public               Use `--public` instead of `--private` if creating a new GitHub repository
  --private              Use `--private` if creating a new GitHub repository (default)
  --allow-dirty          Proceed even if tracked working-tree modifications exist
  --help, -h             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run|-n)
      DRY_RUN=1
      shift
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "Error: --repo requires <owner/name>" >&2; exit 2; }
      REPO_SLUG="$2"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || { echo "Error: --branch requires <name>" >&2; exit 2; }
      BRANCH="$2"
      shift 2
      ;;
    --tag)
      [[ $# -ge 2 ]] || { echo "Error: --tag requires <vX.Y.Z>" >&2; exit 2; }
      if [[ "$2" != v* ]]; then
        echo "Error: Release tag must start with 'v' (for example: v0.1.0)" >&2
        exit 2
      fi
      RELEASE_TAG="$2"
      shift 2
      ;;
    --trigger-release)
      TRIGGER_RELEASE=1
      shift
      ;;
    --public)
      VISIBILITY="--public"
      shift
      ;;
    --private)
      VISIBILITY="--private"
      shift
      ;;
    --allow-dirty)
      ALLOW_DIRTY=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] '
    printf '%q ' "$@"
    printf '\n'
  else
    printf '+ '
    printf '%q ' "$@"
    printf '\n'
    "$@"
  fi
}

redact_url() {
  # Redact any embedded credentials in HTTPS remote URLs before printing.
  sed -E 's#(https?://)[^/@]+@#\1<REDACTED>@#g'
}

redact_tokens() {
  # Redact any NovelAI Persistent API Token values before printing diagnostics.
  sed -E 's/pst-[A-Za-z0-9_-]{20,}/pst-<REDACTED>/g'
}

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$REPO_ROOT" ]]; then
  echo "Error: Not inside a Git repository." >&2
  exit 1
fi
cd "$REPO_ROOT"

echo "==> Repository root: $REPO_ROOT"

# 1. Recursive guard against tracking local handoff notes, environment dumps, or SQLite databases.
FORBIDDEN_TRACKED="$(
  git ls-files -- \
    ':(glob)**/HANDOFF.md' \
    ':(glob)**/.env' \
    ':(glob)**/.env.*' \
    ':(glob)**/*.sqlite' \
    ':(glob)**/*.sqlite3' \
    ':(glob)**/*.db' \
    2>/dev/null || true
)"
if [[ -n "$FORBIDDEN_TRACKED" ]]; then
  echo "Error: Refusing to publish because sensitive/local files are tracked in Git:" >&2
  echo "$FORBIDDEN_TRACKED" >&2
  exit 1
fi

# 2. Scan tracked working-tree and staged index files (excluding test fixtures) for leaked NovelAI `pst-` tokens.
TOKEN_PATTERN='pst-[A-Za-z0-9_-]{20,}'
LEAKED_PST="$(
  {
    git grep -I -n -E "$TOKEN_PATTERN" -- . \
      ':(exclude)src/__tests__/**' \
      ':(exclude)src-tauri/tests/**' \
      ':(exclude)**/*test*' \
      2>/dev/null || true
    git grep --cached -I -n -E "$TOKEN_PATTERN" -- . \
      ':(exclude)src/__tests__/**' \
      ':(exclude)src-tauri/tests/**' \
      ':(exclude)**/*test*' \
      2>/dev/null || true
  } | sort -u
)"
if [[ -n "$LEAKED_PST" ]]; then
  echo "Error: Refusing to publish because a NovelAI Persistent API Token (pst-...) was detected in tracked files:" >&2
  printf '%s\n' "$LEAKED_PST" | redact_tokens >&2
  exit 1
fi

TRACKED_CHANGES="$(git status --porcelain --untracked-files=no)"
if [[ -n "$TRACKED_CHANGES" && "$ALLOW_DIRTY" -ne 1 ]]; then
  echo "Error: Tracked uncommitted changes detected. Commit or stash them first (or pass --allow-dirty):" >&2
  echo "$TRACKED_CHANGES" >&2
  exit 1
fi

if ! git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  echo "Error: Local branch '$BRANCH' does not exist (current HEAD: '$CURRENT_BRANCH')." >&2
  exit 1
fi

# Verify GitHub CLI installation & authentication when needed.
HAS_GH=0
if command -v gh >/dev/null 2>&1; then
  HAS_GH=1
fi

ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
if [[ -n "$ORIGIN_URL" ]]; then
  SAFE_URL="$(printf '%s' "$ORIGIN_URL" | redact_url)"
  echo "==> Verified existing 'origin' remote: $SAFE_URL"
else
  if [[ "$HAS_GH" -ne 1 ]]; then
    echo "Error: No 'origin' remote configured and GitHub CLI ('gh') is not installed." >&2
    exit 1
  fi
  if [[ "$DRY_RUN" -ne 1 ]]; then
    if ! gh auth status >/dev/null 2>&1; then
      echo "Error: No 'origin' remote configured and GitHub CLI ('gh') is not authenticated. Run 'gh auth login' first." >&2
      exit 1
    fi
    if [[ -z "$REPO_SLUG" ]]; then
      GH_OWNER="$(gh api user --jq '.login' 2>/dev/null || true)"
      if [[ -z "$GH_OWNER" ]]; then
        echo "Error: Unable to resolve authenticated GitHub username via 'gh api user'. Pass '--repo <owner/name>' explicitly." >&2
        exit 1
      fi
      REPO_SLUG="${GH_OWNER}/nai-local-studio"
    fi
  else
    if [[ -z "$REPO_SLUG" ]]; then
      GH_OWNER="$(gh api user --jq '.login' 2>/dev/null || true)"
      if [[ -z "$GH_OWNER" ]]; then
        GH_OWNER="<gh-user>"
      fi
      REPO_SLUG="${GH_OWNER}/nai-local-studio"
    fi
  fi
  echo "==> No 'origin' remote found; creating GitHub repository '$REPO_SLUG' ($VISIBILITY)"
  run_cmd gh repo create "$REPO_SLUG" "$VISIBILITY" --source=. --remote=origin
fi

echo "==> Pushing branch '$BRANCH' to origin"
run_cmd git push -u origin "$BRANCH"

if [[ -n "$RELEASE_TAG" ]]; then
  if git rev-parse -q --verify "refs/tags/$RELEASE_TAG" >/dev/null; then
    echo "==> Tag '$RELEASE_TAG' already exists locally"
  else
    echo "==> Creating annotated tag '$RELEASE_TAG' on '$BRANCH'"
    run_cmd git tag -a "$RELEASE_TAG" "$BRANCH" -m "NAI Local Studio $RELEASE_TAG"
  fi
  echo "==> Pushing tag '$RELEASE_TAG' to origin (triggers release.yml GitHub Release)"
  run_cmd git push origin "$RELEASE_TAG"
fi

if [[ "$TRIGGER_RELEASE" -eq 1 ]]; then
  if [[ "$HAS_GH" -ne 1 ]]; then
    echo "Error: '--trigger-release' requires GitHub CLI ('gh') to be installed." >&2
    exit 1
  fi
  if [[ "$DRY_RUN" -ne 1 ]]; then
    if ! gh auth status >/dev/null 2>&1; then
      echo "Error: '--trigger-release' requires an authenticated GitHub CLI session. Run 'gh auth login' first." >&2
      exit 1
    fi
  fi
  echo "==> Dispatching cloud installer workflow (release.yml) on ref '$BRANCH'"
  run_cmd gh workflow run release.yml --ref "$BRANCH"
  echo "==> Monitor cloud Windows (.exe/.msi) & macOS (.dmg) build runs with:"
  echo "    gh run list --workflow=release.yml --limit 3"
fi

echo "==> Done."
