#!/usr/bin/env bash
# A failed or interrupted delivery can leave a release with or without its asset. Never replace a different ZIP.
set -euo pipefail

tag=${1:?Expected a release tag}
directory=${2:?Expected the checked release files}
archive=trakt-extension.zip

if ! gh release view "$tag" --json tagName > /dev/null; then
  gh release create "$tag" --verify-tag --title "$tag" --notes-file "$directory/notes.md"
fi

repository="repos/${GITHUB_REPOSITORY:?Expected the release repository}"
asset=$(gh api "$repository/releases/tags/$tag" | jq -c --arg name "$archive" '.assets[] | select(.name == $name)')
if [[ -n "$asset" ]]; then
  # GitHub can leave an empty starter after an interrupted request. Remove only that exact placeholder.
  if jq -e '.state == "starter" and .size == 0' <<< "$asset" > /dev/null; then
    id=$(jq -er '.id | numbers' <<< "$asset")
    gh api --method DELETE "$repository/releases/assets/$id"
  else
    digest=$(jq -er '.digest' <<< "$asset")
    checksum=$(sha256sum "$directory/$archive")
    if [[ "$digest" != "sha256:${checksum%% *}" ]]; then
      echo 'Existing release ZIP does not match the candidate' >&2
      exit 1
    fi
    exit 0
  fi
fi

gh release upload "$tag" "$directory/$archive"
