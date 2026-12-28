#!/usr/bin/env bash
# Resolve a stable annotated release on the checked-out main history, including retries after main advanced.
set -euo pipefail

tag=${1:?Expected a release tag}
if [[ ! "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo 'Expected a stable vX.Y.Z tag' >&2
  exit 1
fi

ref="refs/tags/$tag"
test "$(git cat-file -t "$ref")" = tag
commit=$(git rev-parse --verify "$ref^{commit}")
git merge-base --is-ancestor "$commit" HEAD
git show "$commit:package.json" | jq -e --arg tag "$tag" '(.name == "@dvcol/trakt-extension") and ("v" + .version == $tag)' > /dev/null
if ! git cat-file -e "$commit:.github/scripts/release-source.sh" 2>/dev/null; then
  echo 'This tag predates verified release builds. Use its original release artifacts.' >&2
  exit 1
fi
if [[ $# -eq 2 ]]; then
  # Downstream jobs must have checked out the exact revision selected before the build.
  test "$commit" = "$2"
  test "$(git rev-parse HEAD)" = "$commit"
fi
printf '%s\n' "$commit"
