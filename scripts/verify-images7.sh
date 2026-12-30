#!/usr/bin/env bash
# Run only on a fresh GitHub-hosted runner. No host deployment here.
set -euo pipefail
[[ $RUNNER_ENVIRONMENT == github-hosted && $GITHUB_EVENT_NAME == push &&
   $GITHUB_REPOSITORY == TimYuhong/yuond-mail-web && $GITHUB_REF == refs/heads/main ]]
kit="$RUNNER_TEMP/kit"
src="$RUNNER_TEMP/source"
assets="$RUNNER_TEMP/assets"
mkdir "$assets" "$RUNNER_TEMP/anonymous"
bash scripts/source-oci7.sh
for repo in "$API" "$PG"; do
  if docker --config "$RUNNER_TEMP/anonymous" pull "$repo:$TAG" >"$RUNNER_TEMP/probe" 2>&1; then
    echo "$repo anonymous pull passed"
  else
    echo "$repo anonymous pull unavailable"
    tail -1 "$RUNNER_TEMP/probe"
  fi
done
echo "$GH_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
for repo in "$API" "$PG"; do
  actual=$(docker buildx imagetools inspect "$repo:$TAG" | awk '$1=="Digest:" {print $2}')
  if [[ $repo == "$API" ]]; then expected=$API_INDEX; else expected=$PG_INDEX; fi
  test "$actual" = "$expected"
  docker buildx imagetools inspect --raw "$repo@$actual" | jq -e \
    '[.manifests[].platform | .os+"/"+.architecture] | sort == ["linux/amd64","linux/arm64"]'
  echo "$repo@$actual"
done
python3 scripts/package-oci7.py --source "$src" --out "$kit" \
    --api "$API@$API_INDEX" --postgres "$PG@$PG_INDEX"
printf '%s\n' "$API@$API_INDEX" "$PG@$PG_INDEX" >"$kit/images.lock"
bash scripts/web-oci7.sh "$kit"
unset GH_TOKEN
mkdir -p "$kit/docs" "$kit/bin" "$kit/scripts/v7-host"
cp "$src"/docs/v7.0.0-{docker,migration}.md "$kit/docs/"
# Use the kit guide published after v7.0.0, frozen in the v7.0.1 tree.
git show 67917d756cc5ba0ab7e5df488362bc2f77cc0564:docs/v7.0.0-images.md > "$kit/docs/v7.0.0-images.md"
cp scripts/v7-host/*.{py,md} "$kit/scripts/v7-host/"
(
  cd "$src/mail-stack/icloud-api"
  CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o "$kit/bin/" \
    ./cmd/maddy-admin-helper ./cmd/mail-backup ./cmd/mail-release
  for b in "$kit/bin/"*; do
    go version -m "$b" | grep -F "GOARCH=$ARCH"
  done
)
# Exercise the exact tar files delivered to the user.
bundle="yuond-mail-$TAG-compose-linux-$ARCH.tar.gz"
images="yuond-mail-$TAG-images-linux-$ARCH.tar.gz"
test -z "$(find "$kit" \( ! -type f ! -type d -o -name '.env' -o -name '*.key' -o -name '*.db' -o -name '*.pem' \) -print -quit)"
tar --sort=name --mtime="@$(git show -s --format=%ct HEAD)" --owner=0 --group=0 --numeric-owner \
  -czf "$assets/$bundle" -C "$kit" .
mkdir "$RUNNER_TEMP/online" "$RUNNER_TEMP/offline"
tar -xzf "$assets/$bundle" -C "$RUNNER_TEMP/online"
bash scripts/smoke-oci7.sh "$RUNNER_TEMP/online" pull
for repo in "$API" "$PG"; do
  if [[ $repo == "$API" ]]; then idx=$API_INDEX; else idx=$PG_INDEX; fi
  docker pull "$repo:$TAG"
  test "$(docker inspect -f '{{.Id}}' "$repo:$TAG")" = "$(docker inspect -f '{{.Id}}' "$repo@$idx")"
  test "$(docker inspect -f '{{.Architecture}}' "$repo:$TAG")" = "$ARCH"
  test "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$repo:$TAG")" = "$SOURCE"
done
docker save "$API:$TAG" "$PG:$TAG" | gzip -1 > "$assets/$images"
docker logout ghcr.io
docker image rm "$API:$TAG" "$PG:$TAG"
docker load -i "$assets/$images"
tar -xzf "$assets/$bundle" -C "$RUNNER_TEMP/offline"
bash scripts/smoke-oci7.sh "$RUNNER_TEMP/offline" offline
(cd "$assets"; sha256sum "$bundle" "$images")
