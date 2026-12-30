#!/usr/bin/env bash
# Export just the three historical tag refs and all their ancestors. Prove
# the result can be opened with no object store or remotes from the source.
set -euo pipefail
umask 077
out=${1:?expected a new absolute output directory}
[[ $out = /* && $(git rev-parse --is-shallow-repository) = false ]]
mkdir -m 700 -- "$out"
export GIT_NO_REPLACE_OBJECTS=1
unset GIT_DIR GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
tags=(refs/tags/archive/pre-ui refs/tags/v6.6.0 refs/tags/v8.1.0-rc.1)
verify() {
  local i=0 tag object commit
  while read -r object commit; do
    tag=${tags[$i]}
    [[ $(git rev-parse "$tag") = "$object" && $(git cat-file -t "$tag") = tag ]]
    [[ $(git rev-parse "$tag^{commit}") = "$commit" ]]
    if ((i > 0)); then git merge-base --is-ancestor "${tags[$((i-1))]}" "$commit"; fi
    printf '%s %s %s %s\n' "$tag" "$object" "$commit" "$(git rev-parse "$commit^{tree}")"
    i=$((i+1))
  done <<'PINS'
f445299ad1d0be26c522f4dd6d31debfabb51e79 7befaf45a44f58c0cd32a4c5c550284f8ac072a2
7eacd280c9bc8403ba6d0d2054a4089c7317ce4f 15ccb5787447d29b28faea86909957d18323be30
6e5f7bdc8fd60d5101c254f53708e3e767d5d934 bedfc255a54ba4257b35dc7e3ec991aea07a38ce
PINS
  [[ $i = 3 ]]
}
verify >"$out/history.txt"
git bundle create "$out/history.bundle" "${tags[@]}"
(
  cd "$tmp"
  git init -q --bare
  git bundle verify "$out/history.bundle"
  git fetch --quiet --no-tags "$out/history.bundle" 'refs/tags/*:refs/tags/*'
  git fsck --full --no-dangling
  verify >restored.txt
  cmp restored.txt "$out/history.txt"
  git rev-list --count --all
)
cd "$out"
sha256sum history.bundle history.txt >SHA256SUMS
sha256sum -c SHA256SUMS
