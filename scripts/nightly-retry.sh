#!/usr/bin/env bash
# Starts a nightly again when GitHub dropped its Mac job: no machine was free for 15 minutes.
# A build that failed, ran out of time or was cancelled by hand is left alone.
#   ATTEMPT=<this try> scripts/nightly-retry.sh <workflow file> [input=value ...]
set -euo pipefail
workflow=$1; shift
attempt=${ATTEMPT:-1}
# A job no machine ever took has no runner.
dropped=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs" \
  --jq '[.jobs[] | select(.conclusion == "cancelled" and (.runner_id // 0) == 0)] | length')
if [ "$dropped" = 0 ]; then echo "A machine took the build: not started again"; exit 0; fi
if [ "$attempt" -ge 12 ]; then echo "::error::GitHub had no free Mac in $attempt tries"; exit 0; fi
inputs=(-f "inputs[attempt]=$((attempt + 1))")
for input in "$@"; do inputs+=(-f "inputs[${input%%=*}]=${input#*=}"); done
gh api -X POST "repos/$GITHUB_REPOSITORY/actions/workflows/$workflow/dispatches" -f "ref=$GITHUB_REF_NAME" "${inputs[@]}"
echo "No free Mac: started try $((attempt + 1))"
