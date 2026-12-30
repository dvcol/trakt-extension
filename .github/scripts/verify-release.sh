#!/usr/bin/env bash
# Match the checkout and packed versions before any upload.
set -euo pipefail

tag=${1:?Expected a release tag}
commit=${2:?Expected a release commit}
directory=${3:?Expected the checked release files}
bash .github/scripts/release-source.sh "$tag" "$commit"
cd "$directory"
test "$(cat source)" = "$tag $commit"
tar -xOzf library.tgz package/package.json | jq -e --arg tag "$tag" '.name == "@dvcol/trakt-extension" and ("v" + .version == $tag)'
unzip -p trakt-extension.zip manifest.json | jq -e --arg tag "$tag" '"v" + .version == $tag'
