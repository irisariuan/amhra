#!/usr/bin/env bash
# Prints run-id=<id> to $GITHUB_OUTPUT when a passing pull_request run of this
# workflow, from a branch of this repository, tested exactly the tree of
# $GITHUB_SHA and still has every artifact named in $NEED. Prints nothing
# otherwise, and CI then runs everything.
#
# Runs from forks are never trusted: their workflow file is theirs to change,
# so their marker and artifacts could claim anything.
set -euo pipefail

tree=$(gh api "repos/$GITHUB_REPOSITORY/git/commits/$GITHUB_SHA" -q .tree.sha)
echo "Commit $GITHUB_SHA has tree $tree"

# Newest first; a tree can have been tested more than once.
runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=ci-passed-$tree&per_page=100" \
	-q "[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == $REPO_ID)
		| .workflow_run.id] | unique | reverse | .[]")

for id in $runs; do
	run=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$id")
	if ! jq -e '.event == "pull_request" and .conclusion == "success"
		and .head_repository.id == (env.REPO_ID | tonumber) and .path == ".github/workflows/ci.yml"' \
		<<<"$run" >/dev/null; then
		echo "Run $id: not a passing PR run from this repository, skipped"
		continue
	fi
	have=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$id/artifacts?per_page=100" \
		-q '[.artifacts[] | select(.expired | not) | .name]')
	missing=""
	for name in ${NEED:-}; do
		jq -e --arg n "$name" 'index($n) != null' <<<"$have" >/dev/null || missing="$missing $name"
	done
	if [[ -n "$missing" ]]; then
		echo "Run $id: missing or expired:$missing, skipped"
		continue
	fi
	url=$(jq -r .html_url <<<"$run")
	echo "Reusing $url: it tested this exact code and passed"
	echo "### Reused results from [PR run $id]($url)" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
	echo "run-id=$id" >> "$GITHUB_OUTPUT"
	exit 0
done

echo "No passing PR run tested this exact code; running everything"
