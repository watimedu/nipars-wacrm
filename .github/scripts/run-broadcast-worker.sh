#!/usr/bin/env bash
set -euo pipefail

: "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?GitHub OIDC token request token is missing}"
: "${ACTIONS_ID_TOKEN_REQUEST_URL:?GitHub OIDC token request URL is missing}"

DEFAULT_WORKER_URLS="https://nipars-wacrm.vercel.app/api/broadcasts/worker https://studypak.vercel.app/api/broadcasts/worker"
RAW_URLS="${BROADCAST_WORKER_URLS:-${BROADCAST_WORKER_URL:-$DEFAULT_WORKER_URLS}}"

token="$({
  curl --fail --silent --show-error \
    --retry 2 --retry-connrefused --retry-max-time 25 --max-time 10 \
    --header "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
    "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=shahid-broadcast-worker"
} | jq --raw-output '.value')"

test -n "${token}" && test "${token}" != "null"

IFS=$' \t\r\n,' read -r -a worker_urls <<< "${RAW_URLS}"

failed=0
for url in "${worker_urls[@]}"; do
  [[ -z "${url}" ]] && continue
  if ! curl --fail-with-body --silent --show-error \
    --proto '=https' \
    --retry 2 --retry-connrefused --retry-max-time 135 --connect-timeout 10 \
    --max-time 110 \
    --header "Authorization: Bearer ${token}" \
    "${url}"; then
    echo "::warning::Broadcast worker tick failed for ${url}" >&2
    failed=1
  fi
done

exit "${failed}"
