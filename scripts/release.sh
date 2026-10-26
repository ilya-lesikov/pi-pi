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

echo "▶ running the tests"
npm run test:all

START="$(git rev-parse HEAD)"
if [ "$DRY_RUN" = 1 ]; then
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  git clone -q . "$WORK/repo"
  cd "$WORK/repo"
fi

TAGS=()
if [ "$PLUGIN" = 1 ]; then
  (cd bb && npm version "$LEVEL" --no-git-tag-version >/dev/null)
  PLUGIN_VERSION="$(node -p 'require("./bb/package.json").version')"
  git commit -q -s -m "chore: bb plugin ${PLUGIN_VERSION}" -- bb/package.json bb/package-lock.json
  TAGS+=("bb-plugin-v${PLUGIN_VERSION}")
fi
npm version "$LEVEL" >/dev/null
VERSION="$(node -p 'require("./package.json").version')"
TAGS=("v${VERSION}" "${TAGS[@]}")
echo "▶ bumped pi-pi to ${VERSION}${PLUGIN_VERSION:+ and the bb plugin to ${PLUGIN_VERSION}}"

if [ "$DRY_RUN" = 1 ]; then
  npm publish --dry-run
  if [ "$PLUGIN" = 1 ]; then
    bash scripts/release-bb-plugin.sh --dry-run
  fi
  echo "✓ dry run: would publish and push ${TAGS[*]}"
  exit 0
fi

# Until something is on npm the bump is only local, and undoing it is safe.
trap 'echo "release stopped before publishing; undo the bump with: git reset --hard ${START} && git tag -d v${VERSION}" >&2' ERR
if [ "$PLUGIN" = 1 ]; then
  # Build and check the plugin before pi-pi goes out, so a broken plugin build
  # does not leave pi-pi released without it.
  bash scripts/release-bb-plugin.sh --dry-run >/dev/null
fi

echo "▶ publishing @ilya-lesikov/pi-pi@${VERSION}"
npm publish
trap 'echo "release stopped after pi-pi ${VERSION} went to npm: finish the remaining steps by hand (see the README)" >&2' ERR
if [ "$PLUGIN" = 1 ]; then
  bash scripts/release-bb-plugin.sh
fi

echo "▶ pushing main and ${TAGS[*]}"
git push --atomic origin main "${TAGS[@]/#/refs/tags/}"
trap - ERR
echo "✓ released ${TAGS[*]}"
