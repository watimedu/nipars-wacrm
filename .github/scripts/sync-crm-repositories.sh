#!/usr/bin/env bash
set -euo pipefail

readonly bootstrap_sha=6d129defb52a9ec56f02c1890777ed293552912a
primary_repo="nipars-wacrm"
if git ls-remote --exit-code "https://github.com/watimedu/shahid-wacrm.git" refs/heads/main >/dev/null 2>&1; then
  primary_repo="shahid-wacrm"
fi
readonly -a repositories=(studypak-wacrm "$primary_repo" srmc-wacrm)
readonly -a worker_files=(
  .github/scripts/run-broadcast-worker.sh
  .github/workflows/scheduled-broadcasts.yml
  src/lib/github-actions-oidc.ts
)
readonly target_input="${1:-}"
case "$target_input" in
  ""|studypak-wacrm|nipars-wacrm|shahid-wacrm|srmc-wacrm) ;;
  *) printf 'Unsupported CRM sync target: %s\n' "$target_input" >&2; exit 1 ;;
esac
target="$target_input"
if [[ "$target" == "nipars-wacrm" || "$target" == "shahid-wacrm" ]]; then
  target="$primary_repo"
fi
declare -a heads=() urls=() updates=()

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"

shared_tree() {
  git read-tree "$1"
  git update-index --force-remove -- "${worker_files[@]}"
  git write-tree
}

snapshot_commit() {
  local tree=$1 parent=$2 message=$3 date
  # A simultaneous run from another repository must create the same shared
  # parent. Use the parent's timestamp instead of this runner's clock.
  date=$(git show -s --format=%cI "$parent")
  GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
    git commit-tree "$tree" -p "$parent" -m "$message"
}

for repository in "${repositories[@]}"; do
  url="https://github.com/watimedu/$repository.git"
  git fetch --no-tags "$url" refs/heads/main
  urls+=("$url")
  heads+=("$(git rev-parse FETCH_HEAD)")
done

# The first shared parent is a snapshot. Subsequent common ancestors are
# already present in all repositories, so no repo's private history is imported.
if base=$(git merge-base --octopus "${heads[@]}"); then
  base_tree=$(shared_tree "$base")
else
  git merge-base --is-ancestor "$bootstrap_sha" "${heads[0]}"
  base_tree=$(shared_tree "$bootstrap_sha")
  bootstrap_date=$(git show -s --format=%cI "$bootstrap_sha")
  base=$(GIT_AUTHOR_DATE="$bootstrap_date" GIT_COMMITTER_DATE="$bootstrap_date" \
    git commit-tree "$base_tree" -m 'CRM shared code baseline')
fi

merged=$base
for i in "${!heads[@]}"; do
  tree=$(shared_tree "${heads[$i]}")
  if [[ "$tree" == "$base_tree" ]]; then continue; fi
  snapshot=$(git commit-tree "$tree" -p "$base" -m "Shared code from ${repositories[$i]}")
  if ! merged_tree=$(git merge-tree --write-tree "$merged" "$snapshot"); then
    printf 'Conflict while combining %s. Review the conflicting paths and reconcile the branches.\n' "${repositories[$i]}" >&2
    printf '%s\n' "$merged_tree" >&2
    exit 1
  fi
  merged=$(git commit-tree "$merged_tree" -p "$merged" -p "$snapshot" -m 'Combine CRM snapshots')
done

tree=$(git rev-parse "$merged^{tree}")
shared=$base
if [[ "$tree" != "$base_tree" ]]; then
  shared=$(snapshot_commit "$tree" "$base" 'Synchronize shared CRM code')
fi

for i in "${!heads[@]}"; do
  head=${heads[$i]}
  git read-tree "$tree"
  git ls-tree -z "$head" -- "${worker_files[@]}" | git update-index -z --index-info
  target_tree=$(git write-tree)
  updates+=("$head")
  if [[ "$target_tree" == "$(git rev-parse "$head^{tree}")" ]] && git merge-base --is-ancestor "$shared" "$head"; then
    continue
  fi
  updates[$i]=$(git commit-tree "$target_tree" -p "$head" -p "$shared" -m 'Sync shared CRM changes')
done

# Ordinary pushes reject concurrent updates. Ask the workflow to refetch and
# reconcile again only if a branch actually advanced since this snapshot.
for i in "${!heads[@]}"; do
  if [[ -n "$target" && "${repositories[$i]}" != "$target" ]]; then continue; fi
  if [[ "${updates[$i]}" == "${heads[$i]}" ]]; then continue; fi
  if ! git push "${urls[$i]}" "${updates[$i]}:refs/heads/main"; then
    remote=$(git ls-remote "${urls[$i]}" refs/heads/main)
    if [[ "${remote%%$'\t'*}" != "${heads[$i]}" ]]; then
      printf 'CRM changes arrived during sync; retrying with current branch tips.\n' >&2
      exit 75
    fi
    exit 1
  fi
done
