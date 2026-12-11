#!/bin/sh
# Fails a PR that changes packages/cli, packages/core, packages/mcp,
# packages/server, the alias packages (packages/analyze,
# packages/sparkforensics), or the root site app without also adding a changeset.
# Run only on pull_request CI events (BASE_REF is the PR's target branch,
# e.g. "main").
set -e

BASE_REF="${1:-main}"
git fetch origin "$BASE_REF" --quiet

CHANGED=$(git diff --name-only "origin/${BASE_REF}...HEAD")

# @sparkforensics/core is in .changeset/config.json's "ignore" list, and
# changesets refuses a changeset that names it together with a package that is
# not ignored, which blocks the release. Fail early with the offending files.
MIXED=""
CORE_ONLY=""
for f in .changeset/*.md; do
  [ "$(basename "$f")" = "README.md" ] && continue
  PKGS=$(awk 'NR==1{next} /^---/{exit} /^["'"'"']/{print}' "$f")
  if echo "$PKGS" | grep -q '@sparkforensics/core' && [ "$(echo "$PKGS" | wc -l)" -gt 1 ]; then
    MIXED="$MIXED $f"
  fi
  # A changeset that names only core is never consumed by "changeset version",
  # so it stays pending and keeps the release action in version-PR mode.
  if echo "$PKGS" | grep -q '@sparkforensics/core' && [ "$(echo "$PKGS" | grep -vc '@sparkforensics/core')" -eq 0 ]; then
    CORE_ONLY="$CORE_ONLY $f"
  fi
done
if [ -n "$MIXED" ]; then
  echo "These changesets name @sparkforensics/core together with other packages:$MIXED"
  echo "Changesets rejects mixed changesets because core is ignored. Remove the @sparkforensics/core line from each."
  exit 1
fi
if [ -n "$CORE_ONLY" ]; then
  echo "These changesets name only the ignored @sparkforensics/core package:$CORE_ONLY"
  echo "No release consumes them. Name the public packages the change reaches (sparkforensics-cli, sparkforensics-mcp, sparkforensics-server, sparkforensics-web) instead."
  exit 1
fi

# Keep in sync with the PACKAGES const in scripts/publish-packages.mjs and the
# mcp-package-name check in .github/workflows/release.yml: those answer "what
# to actually publish", not "what requires a changeset" (core is vendored
# into cli/mcp at pack time, never published on its own; the root site
# package is never published at all, see .changeset/config.json's
# privatePackages.version), so don't merge the lists, just check all three
# when a new package is added.
TOUCHES_PUBLISHABLE=$(echo "$CHANGED" | grep -E '^packages/(cli|core|mcp|server|analyze|sparkforensics)/' || true)

# The root site app: src/ and its top-level build config. Deliberately
# excludes docs-site/ -- that content ships inside the same dist/ but isn't
# an app-behavior change, matching how this gate already treats "in the
# shipped artifact" (docs-site) differently from "publishable/behavioral"
# (packages/core, vendored but gated above) elsewhere in this same check.
TOUCHES_SITE=$(echo "$CHANGED" | grep -E '^src/|^index\.html$|^vite\.config\.ts$|^package\.json$' || true)

if [ -z "$TOUCHES_PUBLISHABLE" ] && [ -z "$TOUCHES_SITE" ]; then
  echo "No changes under packages/cli, packages/core, packages/mcp, packages/server, packages/analyze, packages/sparkforensics, or the root site app; no changeset required."
  exit 0
fi

HAS_CHANGESET=$(echo "$CHANGED" | grep -E '^\.changeset/[^/]+\.md$' | grep -vi '^\.changeset/README\.md$' || true)
if [ -z "$HAS_CHANGESET" ]; then
  echo "This PR touches a publishable package or the root site app but adds no .changeset/*.md file."
  echo "Run 'npx changeset add' and commit the result."
  exit 1
fi

# A change under a detector folder must bump that detector's `version`, or a changeset
# must say the change does not alter tuning knowledge (the reference pages are stamped
# with the version they were reviewed against; see doc-anchor-coverage.js).
DETECTOR_DIRS=$(echo "$CHANGED" | sed -n 's|^\(packages/core/src/detectors/[^/]*\)/.*|\1|p' | sort -u)
EXEMPT=""
for f in $HAS_CHANGESET; do
  grep -qi 'does not alter tuning knowledge' "$f" && EXEMPT=1
done
if [ -z "$EXEMPT" ]; then
  UNBUMPED=""
  for dir in $DETECTOR_DIRS; do
    DIFF=$(git diff -U0 "origin/${BASE_REF}...HEAD" -- "$dir")
    OLD_VERSIONS=$(echo "$DIFF" | grep -E '^-' | grep -Eo '[^A-Za-z]version: [0-9]+' | sort -u || true)
    NEW_VERSIONS=$(echo "$DIFF" | grep -E '^\+' | grep -Eo '[^A-Za-z]version: [0-9]+' | sort -u || true)
    if [ -z "$NEW_VERSIONS" ] || [ "$OLD_VERSIONS" = "$NEW_VERSIONS" ]; then
      UNBUMPED="$UNBUMPED $dir"
    fi
  done
  if [ -n "$UNBUMPED" ]; then
    echo "These detector folders changed without a version bump:$UNBUMPED"
    echo "Raise the detector's \`version\` in its detect.ts, or state \"does not alter tuning knowledge\" in a changeset."
    exit 1
  fi
fi

echo "Changeset present, ok."
