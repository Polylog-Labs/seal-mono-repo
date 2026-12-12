#!/bin/sh
# Vercel skips on exit 0. An unavailable baseline or planner requests a build.
[ -n "${VERCEL_GIT_PREVIOUS_SHA:-}" ] || exit 1
cd ../.. || exit 1
decision=$(node --experimental-strip-types scripts/ci/affected.ts --base "$VERCEL_GIT_PREVIOUS_SHA" --head HEAD --site landing) || exit 1
[ "$decision" = skip ]
