#!/usr/bin/env bash
# Commit the working tree as the CHANGELOG + version PR of a published release
# and let it merge itself (T14102). Run from a checkout of main by release.yml.
#
# A leftover release/v<version> branch (T16270) is reused when its content is
# the same, and replaced when the bot made it and no commit of a person would
# be lost. Anything else is left alone and named with its fix.
#
# Usage: VERSION=<version> GITHUB_REPOSITORY=<owner/repo> open-version-pr.sh
set -euo pipefail

BRANCH="release/v${VERSION}"
BOT="actions@github.com"
TITLE="release: CHANGELOG and versions for v${VERSION}"

git config user.email "$BOT"
git config user.name "GitHub Actions"
git checkout -q -b "$BRANCH"
git commit -qam "$TITLE"

refs="$(git ls-remote origin)"
old="$(awk -v ref="refs/heads/$BRANCH" '$2 == ref { print $1 }' <<<"$refs")"
if [ -z "$old" ]; then
  git push origin "$BRANCH"
else
  git fetch --quiet --depth=1 origin "$old"
  if git diff --quiet "$old" HEAD; then
    echo "$BRANCH already holds this content; it is reused."
  else
    # Authors of the commits main does not have, oldest first.
    authors="$(gh api "repos/${GITHUB_REPOSITORY}/compare/main...$old" --jq '.commits[].commit.author.email')"
    # Another branch or a pull request that still holds the old commit.
    kept="$(awk -v sha="$old" -v ref="refs/heads/$BRANCH" '$1 == sha && $2 != ref { print $2; exit }' <<<"$refs")"
    # No such commit: main already holds the branch, so nothing can be lost.
    if [ -n "$authors" ] && { [ "$(tail -n 1 <<<"$authors")" != "$BOT" ] ||
      { [ -z "$kept" ] && grep -qvxF "$BOT" <<<"$authors"; }; }; then
      echo "::error title=Leftover branch $BRANCH::It holds other content ($old) with commits the release bot did not make. Fix: check it, delete it with 'git push origin :refs/heads/$BRANCH', then re-run this job."
      exit 1
    fi
    echo "Replacing the leftover $BRANCH, which was $old${kept:+ and stays in $kept}."
    git push --force-with-lease="$BRANCH:$old" origin "$BRANCH"
  fi
fi

if [ -z "$(gh pr list --head "$BRANCH" --base main --state open --json number --jq '.[].number')" ]; then
  gh pr create --base main --head "$BRANCH" --label release --title "$TITLE" \
    --body "v${VERSION} is published. This PR records its CHANGELOG section and package versions on main (T14102). It merges itself once CI is green."
fi
gh pr merge "$BRANCH" --auto --merge
# A GITHUB_TOKEN push starts no workflow; dispatch the checks the PR needs.
gh workflow run worktree-napi-prebuild.yml --ref "$BRANCH" || echo "::warning::Could not dispatch worktree-napi-prebuild.yml for $BRANCH."
gh workflow run ci.yml --ref "$BRANCH" || echo "::warning::Could not dispatch ci.yml for $BRANCH; run: gh workflow run ci.yml --ref $BRANCH"
