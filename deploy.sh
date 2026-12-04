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
pnpm test:fast || { echo "ABORT: test:fast failed — fix before deploying"; exit 1; }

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

echo "--- pnpm install"
pnpm install --frozen-lockfile

echo "--- prisma generate"
npx prisma generate
# Card #612: the directory (companies and their schedules) has its own client.
npx prisma generate --config prisma.dir.config.ts

# Card #612: the directory's migrations run BEFORE the build. They only add (schema yosched_dir,
# which the running build never reads), and the new build may read the directory while it builds.
# Its first migration lists the schedule this server has always had (schema public). The
# schedules' own migrations stay last, below.
echo "--- prisma migrate (directory)"
npx prisma migrate deploy --config prisma.dir.config.ts

# Card #612 S3b: any number of ready schedules; the first one must be among them, and every
# schema name must be valid. Anything else stops here, before the build and long before the restart.
echo "--- check schedules"
pnpm run deploy:schedules check

echo "--- build"
pnpm build

echo "--- link static assets into standalone"
ln -sf ../../static .next/standalone/.next/static
ln -sf ../../public .next/standalone/public

# Idempotent permission backfills — keep stored group permission arrays in sync with
# the catalog (a new permission isn't granted to existing/locked groups otherwise).
# Each skips groups that already have the permission, so this is safe every deploy.
# Runs BEFORE the migration so nothing sits between the migration and the restart.
echo "--- backfill group permissions"
pnpm backfill:manual-permission

# Run migrations LAST, immediately before restart. For a destructive
# (column-drop) migration the still-running old process queries the old schema;
# applying the drop only after the (slow) build — right before the (fast)
# restart — shrinks the window where the live process sees a migrated schema
# from the whole build down to a couple of seconds. The new client/build ignore
# the soon-to-be-dropped columns, so building against the pre-migration DB is safe.
echo "--- prisma migrate"
npx prisma migrate deploy
# Card #612 S3a: every other ready schedule's schema (none in this release; the check refuses more).
pnpm run deploy:schedules migrate-others

# Card #612 S3a: the server security settings. The directory copied them from the first schedule
# before the build; the old build may have changed them since. Take the stricter of the two, and
# the first schedule's copy follows the directory. From now on its trigger carries every write.
echo "--- reconcile server security settings"
pnpm run deploy:schedules check
pnpm run deploy:schedules reconcile-security

# Card #674 round 3: the server must run as "localhost" (IPv4 first) or Next proxies every schedule
# rewrite to itself over https (a 500). Edits two lines of the service env file; prints nothing of it.
echo "--- service host"
bash scripts/ensure-service-host.sh "$HOME/YoSched/.env" || { echo "==> ABORT: could not set the service host"; exit 1; }

echo "--- restart service"
sudo -n systemctl restart yosched-app
sleep 3
if ! ss -ltn | grep -q '127.0.0.1:3000 '; then
  echo "==> ABORT: the app is not listening on 127.0.0.1:3000 (the tunnel's target)"
  ss -ltn | grep ':3000 ' || true
  exit 1
fi

# Card #612 S3b: the old build may have made a schedule from its own (older) migrations after the pass
# above. The old process is gone now; this pass waits for any schedule still being made (the
# provisioning lock), then brings every other ready schedule to this build. Until it ends, such a
# schedule answers "being updated" (the schema-version guard), never a wrong-shape query.
echo "--- migrate schedules made during the deploy"
pnpm run deploy:schedules migrate-others || { echo "==> ABORT: deploy incomplete: a schedule made during the deploy is not migrated yet; run the deploy again"; exit 1; }

echo "--- verify"
# App is served under the /yosched basePath now, so the origin login page lives at
# /yosched/login (bare /login 404s). First confirm the bare root 404s — that proves
# basePath actually took effect rather than silently serving at root.
ROOT_STATUS=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/login)
if [ "$ROOT_STATUS" != "404" ]; then
  echo "==> WARNING: bare /login returned $ROOT_STATUS (expected 404) — basePath may not have taken effect"
  systemctl status yosched-app --no-pager | head -10
  exit 1
fi
STATUS=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/yosched/login)
if [ "$STATUS" = "200" ]; then
  echo "==> Deploy successful (bare /login 404s, /yosched/login returns 200)"
else
  echo "==> WARNING: /yosched/login returned $STATUS"
  systemctl status yosched-app --no-pager | head -10
  exit 1
fi
REMOTE
