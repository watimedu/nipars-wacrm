#!/usr/bin/env bash
set -euo pipefail

readonly bootstrap_sha=6d129defb52a9ec56f02c1890777ed293552912a
readonly -a repositories=(studypak-wacrm nipars-wacrm srmc-wacrm)
readonly -a worker_files=(
  .github/scripts/run-broadcast-worker.sh
  .github/workflows/scheduled-broadcasts.yml
  src/lib/github-actions-oidc.ts
)
declare -a heads=() urls=() updates=()

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"

shared_tree() {
  git read-tree "$1"
  git update-index --force-remove -- "${worker_files[@]}"
  git write-tree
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
  base=$(git commit-tree "$base_tree" -m 'CRM shared code baseline')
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
  shared=$(git commit-tree "$tree" -p "$base" -m 'Synchronize shared CRM code')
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

# Prepare every merge before publishing. Ordinary pushes reject a branch that
# advanced after the fetch; the next run can reconcile the new change.
for i in "${!heads[@]}"; do
  if [[ "${updates[$i]}" != "${heads[$i]}" ]]; then
    git push "${urls[$i]}" "${updates[$i]}:refs/heads/main"
  fi
done
