#!/usr/bin/env bash
# Keep ZIP timestamps stable across same-tag retries.
set -euo pipefail

tag=${1:?Expected a release tag}
commit=${2:?Expected a release commit}
directory=${3:?Expected the checked web release files}
export TZ=UTC
stamp=$(git show -s --format=%cd --date=format-local:%Y%m%d%H%M.%S HEAD)
find dist -type f -exec touch -t "$stamp" {} +
pnpm run pack:extension
pnpm run test:extension
cp dist/trakt-extension.zip "$directory/"
printf '%s %s\n' "$tag" "$commit" > "$directory/source"
