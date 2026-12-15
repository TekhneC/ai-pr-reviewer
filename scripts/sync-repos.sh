#!/usr/bin/env bash
set -euo pipefail

# Batch helper to sync GEMINI_API_KEY secret and/or PR review workflow across repos you own.
# Prerequisites: gh CLI authenticated (`gh auth status`)
#
# Usage:
#   GEMINI_API_KEY="AIza..." ./scripts/sync-repos.sh --set-secret
#   GEMINI_API_KEY="AIza..." ./scripts/sync-repos.sh --set-secret repo1 repo2
#   ./scripts/sync-repos.sh --install-workflow repo1 repo2

OWNER="${GITHUB_OWNER:-TekhneC}"
ACTION="${1:-}"
shift || true

if [[ "$ACTION" != "--set-secret" && "$ACTION" != "--install-workflow" ]]; then
  echo "Usage:"
  echo "  GEMINI_API_KEY=... $0 --set-secret [repo1 repo2 ...]       # Omit repo names to target all non-archived repos owned by $OWNER"
  echo "  $0 --install-workflow <repo1> [repo2 ...]                  # Opens a PR adding .github/workflows/pr-review.yml"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_PATH="$SCRIPT_DIR/../templates/caller-pr-review.yml"

if [[ "$ACTION" == "--set-secret" ]]; then
  if [[ -z "${GEMINI_API_KEY:-}" ]]; then
    echo "Error: GEMINI_API_KEY env var is required." >&2
    exit 1
  fi
  if [[ $# -gt 0 ]]; then
    REPOS=("$@")
  else
    mapfile -t REPOS < <(gh repo list "$OWNER" --source --no-archived --limit 200 --json name --jq '.[].name')
  fi
  for name in "${REPOS[@]}"; do
    [[ "$name" == "ai-pr-reviewer" ]] && continue
    full="$OWNER/$name"
    echo "Setting GEMINI_API_KEY on $full..."
    printf '%s' "$GEMINI_API_KEY" | gh secret set GEMINI_API_KEY -R "$full"
  done
  echo "Done."
  exit 0
fi

if [[ "$ACTION" == "--install-workflow" ]]; then
  if [[ $# -eq 0 ]]; then
    echo "Error: specify at least one repo name." >&2
    exit 1
  fi
  CONTENT_B64="$(base64 -w0 < "$TEMPLATE_PATH")"
  BRANCH="chore/add-ai-pr-review"
  for name in "$@"; do
    [[ "$name" == "ai-pr-reviewer" ]] && continue
    full="$OWNER/$name"
    echo "Installing workflow PR on $full..."
    DEFAULT_BRANCH="$(gh repo view "$full" --json defaultBranchRef --jq '.defaultBranchRef.name')"
    BASE_SHA="$(gh api "repos/$full/git/ref/heads/$DEFAULT_BRANCH" --jq '.object.sha')"
    gh api -X POST "repos/$full/git/refs" -f ref="refs/heads/$BRANCH" -f sha="$BASE_SHA" >/dev/null 2>&1 || true
    EXISTING_SHA="$(gh api "repos/$full/contents/.github/workflows/pr-review.yml?ref=$BRANCH" --jq '.sha' 2>/dev/null || true)"
    if [[ -n "$EXISTING_SHA" ]]; then
      gh api -X PUT "repos/$full/contents/.github/workflows/pr-review.yml" \
        -f branch="$BRANCH" \
        -f message="chore: update automated AI PR review workflow" \
        -f sha="$EXISTING_SHA" \
        -f content="$CONTENT_B64" >/dev/null
    else
      gh api -X PUT "repos/$full/contents/.github/workflows/pr-review.yml" \
        -f branch="$BRANCH" \
        -f message="chore: add automated AI PR review workflow" \
        -f content="$CONTENT_B64" >/dev/null
    fi
    gh pr create -R "$full" \
      --base "$DEFAULT_BRANCH" \
      --head "$BRANCH" \
      --title "chore: add automated Gemini PR review workflow" \
      --body "Adds thin caller workflow referencing \`TekhneC/ai-pr-reviewer/.github/workflows/pr-review.yml@main\`." || true
  done
  echo "Done."
fi
