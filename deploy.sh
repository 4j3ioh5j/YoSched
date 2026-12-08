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

# Card #613 slice 3a: while a company is frozen for its move, refuse a build that would not enforce it (one whose
# tree lacks the company_moves migration). Before anything is installed, generated or migrated.
echo "--- company moves"
bash scripts/check-company-moves.sh "$HOME/YoSched" "$HOME/YoSched/.env" || { echo "==> ABORT: a company is frozen for a move and this build would ignore it"; exit 1; }

echo "--- pnpm install"
pnpm install --frozen-lockfile

# Card #753 slice G: the server's public address is one install value, AUTH_URL in the service settings file.
# Checked before the migrations and the build; prints the address only, nothing else of the file.
echo "--- public address"
pnpm exec tsx scripts/check-public-address.ts "$HOME/YoSched/.env" || { echo "==> ABORT: the server's public address (AUTH_URL) is missing or wrong"; exit 1; }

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

# Card #753 slice B: the server security settings live only in the directory; the first schedule's old
# copy is no longer read or reconciled (that step would re-tighten the directory from stale values).
echo "--- check schedules after the migrations"
pnpm run deploy:schedules check

# Card #674 round 3: the server must run as "localhost" (IPv4 first) or Next proxies every schedule
# rewrite to itself over https (a 500). Edits two lines of the service env file; prints nothing of it.
echo "--- service host"
bash scripts/ensure-service-host.sh "$HOME/YoSched/.env" || { echo "==> ABORT: could not set the service host"; exit 1; }

# >>> move and restart
# Card #753 slice C2: the restart is ONE supervised systemd job: it stops the app, moves the first schedule's
# data out of schema public into its own area (once; a later deploy finds it moved and only finishes its backup
# files), and starts the app again. The job belongs to systemd, not to this ssh session: a lost connection or a
# canceled deploy ends only the waiting client, the job runs on, and the script's own trap starts the app; if
# the job is killed outright, its ExecStopPost does. (The manual's permission backfill is gone: every schedule
# but public gets the grant from migrate-others, and after the move no schedule is in public.) Its stdin is
# /dev/null: --pipe would hand it this shell's stdin, which is the rest of this script (ssh bash -s).
echo "--- stop the app, move the first schedule (once), start the app"
MOVE_RC=0
sudo -n systemd-run --unit=yosched-move-first --collect --wait --pipe --quiet \
  --working-directory="$HOME/YoSched" \
  -p ExecStopPost="/usr/bin/systemctl start yosched-app" \
  /bin/bash "$HOME/YoSched/scripts/move-first-schedule.sh" "$HOME/YoSched" "$(id -un)" \
  "$(dirname "$(command -v pnpm)"):$(dirname "$(command -v node)"):/usr/bin:/bin" < /dev/null || MOVE_RC=$?
# The job's code (the move's): 0 moved or already moved; 10 not moved, nothing changed; 11 moved, backup files
# left in the old folder; anything else (12: the commit's answer was lost; a killed job): the row says which.
MOVE_MSG=""
case "$MOVE_RC" in
  0) ;;
  10) MOVE_MSG="deploy incomplete: the first schedule was not moved; nothing changed; run the deploy again" ;;
  11) MOVE_MSG="deploy incomplete: the first schedule moved; some of its backup files are still in the old folder; run the deploy again to finish" ;;
  *)
    STORAGE=$(pnpm run --silent deploy:schedules first-storage 2>/dev/null | sed -n 's/^first-storage=//p' | tail -1) || STORAGE=""
    case "$STORAGE" in
      moved) MOVE_MSG="deploy incomplete: the move ended with code $MOVE_RC after the first schedule moved; run the deploy again to finish its backup files" ;;
      public) MOVE_MSG="deploy incomplete: the move ended with code $MOVE_RC before the first schedule moved; nothing changed; run the deploy again" ;;
      *) MOVE_MSG="deploy incomplete: the move ended with code $MOVE_RC and the first schedule's storage couldn't be read; check where it is before running the deploy again" ;;
    esac ;;
esac
[ -z "$MOVE_MSG" ] || echo "==> WARNING: $MOVE_MSG"
# Whatever the job's code: the app must be listening again (it was started by the job; up to 60 s).
LISTENING=no
for _ in $(seq 1 60); do
  if ss -ltn | grep -q '127.0.0.1:3000 '; then LISTENING=yes; break; fi
  sleep 1
done
if [ "$LISTENING" != yes ]; then
  echo "==> ABORT: the app is not listening on 127.0.0.1:3000 (the tunnel's target)"
  ss -ltn | grep ':3000 ' || true # only shows what does listen there
  exit 1
fi
# <<< move and restart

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
  if [ -n "$MOVE_MSG" ]; then echo "==> ABORT: $MOVE_MSG (the app runs: /yosched/login returns 200)"; exit 1; fi
  echo "==> Deploy successful (bare /login 404s, /yosched/login returns 200)"
else
  echo "==> WARNING: /yosched/login returned $STATUS"
  systemctl status yosched-app --no-pager | head -10
  exit 1
fi
REMOTE
