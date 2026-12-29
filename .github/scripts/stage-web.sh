#!/usr/bin/env bash
# Check the web tree and save the library before the extension build clears dist.
set -euo pipefail

tag=${1:?Expected a release tag}
directory=${2:?Expected a destination for release files}
pnpm run test:pwa
pnpm run test:package
jq -e --arg tag "$tag" '"v" + .version == $tag' dist/manifest.json
mkdir "$directory"
pnpm pack --out "$directory/library.tgz"
pnpm --silent run release:changelog > "$directory/notes.md"
head -n 1 "$directory/notes.md" | grep -F "[${tag#v}]"
