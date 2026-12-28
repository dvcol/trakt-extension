#!/usr/bin/env bash
# npm versions are immutable. Retry only when the registry confirms this version is absent.
set -euo pipefail

tag=${1:?Expected a release tag}
archive=${2:?Expected the packed library}
registry=https://registry.npmjs.org
metadata=$(mktemp)
trap 'rm -f "$metadata"' EXIT
status=$(curl --silent --show-error --output "$metadata" --write-out '%{http_code}' \
  "$registry/@dvcol%2Ftrakt-extension/${tag#v}")

case "$status" in
  200)
    expected=$(jq -er '.dist.integrity' "$metadata")
    actual=$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)
    if [[ "$expected" != "sha512-$actual" ]]; then
      echo 'Existing npm package does not match the candidate' >&2
      exit 1
    fi
    ;;
  404)
    printf '%s\n' "//registry.npmjs.org/:_authToken=\${NODE_AUTH_TOKEN}" > "$metadata"
    NPM_CONFIG_USERCONFIG="$metadata" npm publish "$archive" --ignore-scripts --access public --registry "$registry"
    ;;
  *)
    echo "Unexpected registry status $status" >&2
    exit 1
    ;;
esac
