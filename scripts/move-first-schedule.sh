#!/bin/bash
# Card #753 slice C: move the first schedule's data out of schema public, with the app stopped.
#
# Run as root by ONE supervised systemd job (deploy.sh, from slice C2), never by the deploy's ssh session:
#   sudo -n systemd-run --unit=yosched-move-first --collect --wait --pipe --working-directory=<repo> \
#     -p ExecStopPost="/usr/bin/systemctl start yosched-app" \
#     bash <repo>/scripts/move-first-schedule.sh <repo> <deploy user> <PATH holding pnpm and node>
# An ssh disconnect kills only the waiting client; the job runs on. This script starts the app again when it
# ends for any reason it can see (its EXIT trap); if it is killed outright, the unit's ExecStopPost does.
#
# Arguments (never literals in here): the repo folder (system units start in /, and runuser keeps the
# folder), the user the deploy runs as (who owns the repo, the .env and ~/yosched-backups), and the PATH
# that finds pnpm and node for that user (a system unit's PATH has neither).
#
# Exit code: the move's own (prisma/deploy-schedules.ts move-first):
#   0 moved (or already moved), files in place; 10 NOT moved, nothing changed; 11 moved, backup files left
#   in the old folder. Anything that stops this script before the move starts is 10. A move ended by a
#   signal passes its code through (deploy.sh treats every other code as unknown).
set -euo pipefail

NOT_MOVED=10
APP=yosched-app
child=""

start_app() {
  if systemctl start "$APP"; then
    echo "--- the app was started again"
  else
    echo "WARNING: the app couldn't be started from here (the job's ExecStopPost starts it too)" >&2
  fi
}
on_exit() {
  local rc=$?
  trap - EXIT
  start_app
  exit "$rc"
}
# A stop request while the move runs: pass it on, and wait for the move to end (it either commits or rolls
# back; the app must not start while it still holds the data). Before the move started: nothing changed.
on_signal() {
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then
    echo "--- stop requested: waiting for the move to end" >&2
    kill -TERM "$child" 2>/dev/null || true # it may have just ended; the wait below reads its code
  else
    exit "$NOT_MOVED"
  fi
}
trap on_exit EXIT
trap on_signal TERM INT HUP

REPO="${1:-}"
DEPLOY_USER="${2:-}"
TOOL_PATH="${3:-}"
if [ -z "$REPO" ] || [ -z "$DEPLOY_USER" ] || [ -z "$TOOL_PATH" ]; then
  echo "ABORT: usage: move-first-schedule.sh <repo> <deploy user> <PATH with pnpm>; nothing was moved" >&2
  exit "$NOT_MOVED"
fi
if ! cd "$REPO"; then
  echo "ABORT: can't enter the repo folder; nothing was moved" >&2
  exit "$NOT_MOVED"
fi
for f in package.json .env; do
  if [ ! -f "$f" ]; then
    echo "ABORT: no $f in the repo folder; nothing was moved" >&2
    exit "$NOT_MOVED"
  fi
done
found=""
IFS=: read -r -a dirs <<< "$TOOL_PATH"
for d in "${dirs[@]}"; do
  if [ -n "$d" ] && [ -x "$d/pnpm" ]; then found="$d/pnpm"; break; fi
done
if [ -z "$found" ]; then
  echo "ABORT: pnpm isn't on the PATH given; nothing was moved" >&2
  exit "$NOT_MOVED"
fi

echo "--- stopping the app for the move"
if ! systemctl stop "$APP"; then
  echo "ABORT: the app couldn't be stopped; nothing was moved" >&2
  exit "$NOT_MOVED"
fi

echo "--- moving the first schedule"
# runuser (no -p) sets HOME to the deploy user's, so the tool finds that user's backup folder.
runuser -u "$DEPLOY_USER" -- env PATH="$TOOL_PATH" pnpm run deploy:schedules move-first &
child=$!
rc=0
while :; do
  wait "$child" && rc=0 || rc=$?
  # A trapped signal ends `wait` early; only a child that is gone has given its code.
  if kill -0 "$child" 2>/dev/null; then continue; fi
  break
done
child=""
echo "--- the move ended with code $rc"
exit "$rc"
