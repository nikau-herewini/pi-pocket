#!/usr/bin/env bash
# Mirror TannerMidd/pi-pocket:main into the filtered upstream branch without .github.
set -euo pipefail

UPSTREAM_URL="https://github.com/TannerMidd/pi-pocket.git"
REMOTE="origin"
BASE_REF="refs/remotes/origin/upstream"
PUSH=0

usage() {
    cat <<'EOF'
Usage: sync-upstream.sh [--push | --dry-run] [--base-ref REF] [--remote NAME] [--upstream-url URL]

Fetch upstream main without tags and create a filtered snapshot commit that
excludes .github, recording the original SHA in an Upstream-Source trailer.

Options:
  --dry-run            Create the local snapshot commit and print the diff without pushing (default)
  --push               Push the snapshot commit to <remote>:refs/heads/upstream
  --base-ref REF       Existing filtered upstream commit to build on (default: refs/remotes/origin/upstream)
  --remote NAME        Remote to push to when --push is set (default: origin)
  --upstream-url URL   Upstream repository URL to fetch from
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --push)
            PUSH=1
            shift
            ;;
        --dry-run)
            PUSH=0
            shift
            ;;
        --base-ref)
            BASE_REF="$2"
            shift 2
            ;;
        --remote)
            REMOTE="$2"
            shift 2
            ;;
        --upstream-url)
            UPSTREAM_URL="$2"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

summary() {
    echo "$1"
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
        echo "$1" >> "$GITHUB_STEP_SUMMARY"
    fi
}

previous="$(git log -1 --format='%(trailers:key=Upstream-Source,valueonly)' "$BASE_REF" | tr -d '[:space:]')"
if [[ ! "$previous" =~ ^[0-9a-f]{40}$ || -n "$(git ls-tree "$BASE_REF" -- .github)" ]]; then
    echo "::error::Base ref '$BASE_REF' is missing its filtered sync baseline (Upstream-Source trailer or clean .github)." >&2
    exit 1
fi

git fetch --no-tags "$UPSTREAM_URL" refs/heads/main
target="$(git rev-parse FETCH_HEAD)"

if ! git merge-base --is-ancestor "$previous" "$target"; then
    echo "::error::Upstream source $target does not descend from $previous." >&2
    exit 1
fi

# Read the source tree without checking it out or touching the working tree.
index_dir="$(mktemp -d)"
trap 'rm -r -- "$index_dir"' EXIT
export GIT_INDEX_FILE="$index_dir/index"

git read-tree "$target"
git rm -rf --cached --ignore-unmatch -- .github >/dev/null
tree="$(git write-tree)"

if [[ "$tree" == "$(git rev-parse "$BASE_REF^{tree}")" ]]; then
    summary "No source changes outside .github through $target."
    exit 0
fi

echo "Upstream commits in $previous..$target:"
git log --oneline -n 30 "$previous..$target"
commit_count="$(git rev-list --count "$previous..$target")"
if [[ "$commit_count" -gt 30 ]]; then
    echo "... ($commit_count commits total)"
fi

commit="$(git commit-tree "$tree" -p "$BASE_REF" \
    -m 'Sync upstream source without .github' \
    -m "Upstream-Source: $target")"

if [[ "$PUSH" -eq 1 ]]; then
    git push "$REMOTE" "$commit:refs/heads/upstream"
    summary "Synced source $target to upstream as $commit."
else
    echo ""
    echo "Dry run complete (not pushed)."
    echo "Previous Upstream-Source: $previous"
    echo "Target Upstream-Source:   $target"
    echo "Snapshot commit:          $commit"
    echo ""
    git diff --stat "$BASE_REF" "$commit"
fi
