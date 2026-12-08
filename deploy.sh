#!/usr/bin/env bash
set -euo pipefail

# devenv's name for the staging VM. YOSCHED_STAGING_SSH replaces it with full ssh
# target args (e.g. "-o HostKeyAlias=yosched-staging <vm-tailscale-ip>") while that name
# does not resolve. The old dph-devbox-yosched-staging host is gone (SSD rebuild).
STAGING_HOST="yosched-staging"
read -r -a STAGING_SSH <<< "${YOSCHED_STAGING_SSH:-$STAGING_HOST}"
DEPLOY_DIR="YoSched"
SERVICE_NAME="yosched-app"

echo "==> Running test gate..."
# Card #785: the tests have a time limit of their own (YOSCHED_TEST_TIMEOUT seconds, default 30 min). timeout runs
# inside the capped run's scope and signals its whole process group, so a stalled run is stopped (killed 30 s later if
# it ignores the signal) and the deploy aborts before anything is pushed.
devbox-run-capped -- timeout --kill-after=30 ${YOSCHED_TEST_TIMEOUT:-1800} pnpm test:fast || { echo "ABORT: test:fast failed or ran past its time limit — fix before deploying"; exit 1; }

# Card #235: every release raises the version. Compare with the last released commit
# (origin's main, freshly fetched); a re-deploy of that same commit is allowed.
echo "==> Checking the release version..."
git fetch -q origin main || { echo "ABORT: could not fetch origin to check the version"; exit 1; }
HEAD_SHA=$(git rev-parse HEAD)
RELEASED_SHA=$(git rev-parse origin/main)
HEAD_VER=$(git show HEAD:package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version??""))') || { echo "ABORT: could not read this commit's version"; exit 1; }
RELEASED_VER=$(git show origin/main:package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version??""))') || { echo "ABORT: could not read the released version"; exit 1; }
node scripts/check-release-version.mjs "$HEAD_SHA" "$RELEASED_SHA" "$HEAD_VER" "$RELEASED_VER" || { echo "ABORT: raise the version before releasing"; exit 1; }
echo "    $RELEASED_VER -> $HEAD_VER"

echo "==> Pushing to GitHub..."
git push

echo "==> Deploying on staging..."
ssh "${STAGING_SSH[@]}" "bash -s" << 'REMOTE'
set -euo pipefail
cd ~/YoSched

echo "--- git pull"
git pull --ff-only
# Card #613 slice 4: every step after the pull is scripts/server-update.sh (the pulled copy), the same script a new
# server runs (docs/SERVER-INSTALL.md).
bash scripts/server-update.sh
REMOTE
