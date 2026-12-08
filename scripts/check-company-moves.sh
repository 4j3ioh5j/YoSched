#!/bin/bash
# Card #613 slice 3a: the rollback guard for company moves. deploy.sh runs it on the server, after git pull and
# before any migration or build:
#
#   bash scripts/check-company-moves.sh <checkout folder> <service settings file>
#
# A company frozen for a move (or switched, slice 3c) is enforced ONLY by the app code that reads
# yosched_dir.company_moves. A build without that code would quietly make the company writable again (and serve a
# switched company's old data). So while the table holds a row, this refuses any build whose
# prisma/dir/migrations lacks the company_moves migration, naming each company.
#
# ROLLBACK PROCEDURE (also on card #613): a rollback is always a NEW commit on main that reverts the slice, with a
# higher version, deployed by the deploy.sh in that same tree. Never check out an old tree. The revert keeps this
# script and its call in deploy.sh. Before reverting, unfreeze every frozen company (and undo every switch) on its
# company page; this check refuses the deploy until then.
#
# Exit 0: the build has the migration, or no move is recorded (or the table does not exist yet).
# Exit 1: refused, or the database could not be asked (fails closed).
set -euo pipefail

CHECKOUT="${1:?usage: check-company-moves.sh <checkout folder> <service settings file>}"
ENV_FILE="${2:?usage: check-company-moves.sh <checkout folder> <service settings file>}"

if compgen -G "${CHECKOUT}/prisma/dir/migrations/*_company_moves_613" > /dev/null; then
  echo "company moves: this build reads them"
  exit 0
fi

if [ ! -r "$ENV_FILE" ]; then
  echo "company moves: can't read the service settings file, so the check can't run" >&2
  exit 1
fi

# The connection string comes from the settings file only (never this shell's environment), and is handed to node
# in its environment, never on a command line. Nothing of it is printed.
DB_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE" | tail -n 1)"
# A value in matching double or single quotes (both are valid in a .env file) loses them; anything else is kept
# as it is, and an address node can't use fails closed below (review #5415).
case "$DB_URL" in
  \"*\") DB_URL="${DB_URL#\"}"; DB_URL="${DB_URL%\"}" ;;
  \'*\') DB_URL="${DB_URL#\'}"; DB_URL="${DB_URL%\'}" ;;
esac
if [ -z "$DB_URL" ]; then
  echo "company moves: the service settings file has no DATABASE_URL, so the check can't run" >&2
  exit 1
fi

cd "$CHECKOUT"
CHECK_DB_URL="$DB_URL" node --input-type=module -e '
import pg from "pg";
let c = null;
try {
  // Parsed inside the try: a bad address fails closed with only its error code, never its text (review #5415).
  const u = new URL(process.env.CHECK_DB_URL);
  u.searchParams.delete("schema");
  c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  const t = (await c.query(`SELECT to_regclass($1)::text AS t`, [`yosched_dir."company_moves"`])).rows[0].t;
  if (!t) { console.log("company moves: none recorded"); process.exit(0); }
  const rows = (await c.query(`SELECT m."companyId", c."name" FROM yosched_dir."company_moves" m
    LEFT JOIN yosched_dir."companies" c ON c."id" = m."companyId" ORDER BY m."companyId"`)).rows;
  if (!rows.length) { console.log("company moves: none recorded"); process.exit(0); }
  const names = rows.map((r) => r.name ? `"${r.name}"` : `company ${r.companyId}`).join(", ");
  console.error(`company moves: ${names} ${rows.length === 1 ? "is" : "are"} frozen for a move, and this build would ignore it. Finish or undo the move first (unfreeze, or undo the switch), then deploy.`);
  process.exit(1);
} catch (e) {
  console.error(`company moves: the database could not be asked (${e?.code ?? "error"}), so the deploy stops`);
  process.exit(1);
} finally {
  await c?.end().catch(() => {});
}
'
