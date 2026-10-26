#!/usr/bin/env bash
# Releases pi-pi, and the bb plugin in bb/ when bb/ changed since its last
# release, both bumped by the same level:
#
#   npm run release -- patch|minor|major
#   npm run release:dry -- patch|minor|major
#
# Runs the full test suite, commits the bumps and tags them vX.Y.Z and
# bb-plugin-vX.Y.Z, publishes both packages to npm and pushes main with exactly
# those tags. The dry run does all of it in a throwaway clone and stops short of
# publishing and pushing.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  echo "usage: $0 [--dry-run] patch|minor|major" >&2
  exit 2
}

DRY_RUN=0
LEVEL=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    patch|minor|major) LEVEL="$arg" ;;
    *) usage ;;
  esac
done
[ -n "$LEVEL" ] || usage

fail() {
  echo "ERROR: $1" >&2
  exit 1
}

[ -z "$(git status --porcelain)" ] || fail "the working tree has uncommitted changes."
[ "$(git symbolic-ref --short HEAD 2>/dev/null)" = main ] || fail "release from main."
git fetch -q origin main
git merge-base --is-ancestor origin/main HEAD || fail "origin/main has commits main lacks: pull first."
if [ "$DRY_RUN" = 0 ]; then
  npm whoami >/dev/null 2>&1 || fail "not logged in to npm: run npm login."
fi

PLUGIN=1
LAST_PLUGIN_TAG="$(git describe --tags --abbrev=0 --match 'bb-plugin-v*' 2>/dev/null || true)"
if [ -n "$LAST_PLUGIN_TAG" ] && git diff --quiet "$LAST_PLUGIN_TAG" HEAD -- bb; then
  PLUGIN=0
  echo "▶ bb/ is unchanged since ${LAST_PLUGIN_TAG}: the bb plugin is not released"
fi

next_version() {
  node -e '
    const [major, minor, patch] = process.argv[1].split(".").map(Number);
    const next = { major: [major + 1, 0, 0], minor: [major, minor + 1, 0], patch: [major, minor, patch + 1] };
    console.log(next[process.argv[2]].join("."));
  ' "$(node -p "require(\"./$1/package.json\").version")" "$LEVEL"
}
# npm version commits before it tags, so a taken tag would fail it halfway.
VERSION="$(next_version .)"
if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null; then
  fail "tag v${VERSION} already exists."
fi
[ -z "$(npm view "@ilya-lesikov/pi-pi@${VERSION}" version 2>/dev/null)" ] || fail "pi-pi ${VERSION} is already on npm."
if [ "$PLUGIN" = 1 ]; then
  PLUGIN_VERSION="$(next_version bb)"
  if git rev-parse -q --verify "refs/tags/bb-plugin-v${PLUGIN_VERSION}" >/dev/null; then
    fail "tag bb-plugin-v${PLUGIN_VERSION} already exists."
  fi
  [ -z "$(npm view "@ilya-lesikov/bb-plugin-pi-pi@${PLUGIN_VERSION}" version 2>/dev/null)" ] || fail "the bb plugin ${PLUGIN_VERSION} is already on npm."
fi

echo "▶ running the tests"
npm run test:all

START="$(git rev-parse HEAD)"
if [ "$DRY_RUN" = 1 ]; then
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  git clone -q . "$WORK/repo"
  cd "$WORK/repo"
fi

UNDO="git reset --hard ${START}; git tag -d v${VERSION} 2>/dev/null"
if [ "$DRY_RUN" = 0 ]; then
  trap 'echo "release stopped before publishing; undo the local bump with: ${UNDO}" >&2' ERR
fi

TAGS=("v${VERSION}")
if [ "$PLUGIN" = 1 ]; then
  (cd bb && npm version "$LEVEL" --no-git-tag-version >/dev/null)
  git commit -q -s -m "chore: bb plugin ${PLUGIN_VERSION}" -- bb/package.json bb/package-lock.json
  TAGS+=("bb-plugin-v${PLUGIN_VERSION}")
fi
npm version "$LEVEL" >/dev/null
echo "▶ bumped pi-pi to ${VERSION}${PLUGIN_VERSION:+ and the bb plugin to ${PLUGIN_VERSION}}"

if [ "$DRY_RUN" = 1 ]; then
  npm publish --dry-run
  if [ "$PLUGIN" = 1 ]; then
    bash scripts/release-bb-plugin.sh --dry-run
  fi
  echo "✓ dry run: would publish and push ${TAGS[*]}"
  exit 0
fi

if [ "$PLUGIN" = 1 ]; then
  # Build and check the plugin before pi-pi goes out, so a broken plugin build
  # does not leave pi-pi released without it.
  bash scripts/release-bb-plugin.sh --dry-run >/dev/null
fi

echo "▶ publishing @ilya-lesikov/pi-pi@${VERSION}"
# A failed publish may still have reached the registry.
trap 'echo "npm publish failed: once \`npm view @ilya-lesikov/pi-pi@${VERSION}\` succeeds and lists no such version, undo with: ${UNDO}; otherwise finish by hand (see the README)" >&2' ERR
npm publish
trap 'echo "release stopped after pi-pi ${VERSION} went to npm: finish the remaining steps by hand (see the README)" >&2' ERR
if [ "$PLUGIN" = 1 ]; then
  bash scripts/release-bb-plugin.sh
fi

echo "▶ pushing main and ${TAGS[*]}"
git push --atomic origin main "${TAGS[@]/#/refs/tags/}"
trap - ERR
echo "✓ released ${TAGS[*]}"
