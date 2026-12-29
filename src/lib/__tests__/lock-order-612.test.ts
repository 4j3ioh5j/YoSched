// Card #612 S3a: the lock-order harness (Codex #4010, #4023; owner decision #91). Every writer
// that can touch the directory or a schedule's users, groups or scheduling_preferences is modeled
// as the list of SQL statements it runs, in order, on a private throwaway Postgres
// (src/lib/__tests__/pg-harness.ts; never the live database) with the real triggers. For every
// ordered pair (A, B) and every pause point k of A, A runs its first k statements, B then runs
// to its end (or until it waits on a lock), and A finishes. Any deadlock (40P01), lock timeout
// (55P03) or other error is a finding.
//
// Three lock orders are swept:
//   r3: dirWrite locks the first schedule's users only; guarded changes take the advisory lock first.
//   r4: dirWrite locks the touched schedule tables, then logins, then the advisory lock, always.
//   r5: the touched tables, then the schedule rows the mirrors write, then logins, then the
//       advisory lock only in guarded changes (setServerAdmin, deleteLogin).
// r3 must reproduce #4010 (restore vs saveServerSecurity), r4 must reproduce #4023 (a users edit
// vs recordFailedAttempt), and r5 must have no finding at all.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { startTestPg, type TestPg } from "./pg-harness";
import { readCatalog, type Db } from "@/lib/backup/engine";
import { topoOrder } from "@/lib/backup/tables";
import { dirWritePlan, DIR_TOUCHED_TABLES, SCHEDULES_SHARE_LOCK_SQL } from "@/lib/directory/dir-write";
import { lockForDirectoryReplace } from "@/lib/backup/directory-restore";
import { CAN_MANAGE_COMPANY_SQL, CAN_MANAGE_COMPANY_ANY_SQL } from "@/lib/directory/company-admin";
import { DELETE_SQL } from "@/lib/directory/delete";
import { ERASE_SQL, dropSchemaSql } from "@/lib/directory/erase";
import { COMPANY_RESTORE_SQL } from "@/lib/directory/company-restore";
import { REBUILD_TX1_LOCKS } from "@/lib/directory/rebuild";
import { FIRST_RUN_LOCK_SQL, FIRST_RUN_READY_SQL, scheduleRowsSql } from "@/lib/directory/provision";
import { OTHER_SERVERS_ADD_LOCK_SQL, OTHER_SERVERS_WRITE_LOCK_SQL } from "@/lib/directory/other-servers";
import { OTHER_SERVERS_RESTORE_LOCK_SQL } from "@/lib/backup/other-servers-part";
import { COMPANY_MOVES_GUARD_LOCK_SQL, MOVE_OF_COMPANY_SQL } from "@/lib/directory/company-moves";
import { COMPANY_MOVES_RESTORE_LOCK_SQL } from "@/lib/backup/company-moves-part";
import { lockAddresses, lockDirectoryMeta } from "@/lib/backup/directory-meta";

type Variant = "r3" | "r4" | "r5";
type Step = { label: string; sql: string; params?: unknown[] };
/** restore: a restore path (the fence runs one at a time). scheduleWriter: a gated schedule write
 *  (holds "@directory" shared and its schedule gate, so the fence keeps every restore out). */
type Actor = { name: string; restore?: boolean; scheduleWriter?: boolean; steps: Step[] };
type Finding = { a: string; k: number; at: string; b: string; code: string; who: "A" | "B"; message: string };

// The schedules, in id order (the order every multi-schedule lock walks them in).
const SCHEDULES = [
  { id: "sb0000000000000000000000", schema: "s_b" },
  { id: "smain0000000000000000000", schema: "public" },
];
/** The schedule tables a directory transaction can touch: the users mirror, the
 *  scheduling_preferences mirror, and the reads of assert_usable_server_admin. */
const DIR_TOUCHED = new Set(["groups", "scheduling_preferences", "users"]);
const ADVISORY = `SELECT pg_advisory_xact_lock(hashtextextended('yosched_dir:server-admins:', 0))`;
const MIRROR_ON = `SELECT set_config('yosched.mirror', '1', true)`;
const MIRROR_OFF = `SELECT set_config('yosched.mirror', '', true)`;
const ASSERT = `SELECT yosched_dir.assert_usable_server_admin()`;

// The planned S3a server_settings table and its two mirrors (r2 item 4). Used only while the
// real migration is not in the tree yet; the harness then runs on the real one.
// Logins: lA and lC are server administrators, lD is not. lC always stays usable (no actor
// touches it or its group), so no pair can legitimately end with nobody to sign in.
const LOGINS = [
  { id: "lA", email: "user-1@example.com", admin: true },
  { id: "lC", email: "user-2@example.com", admin: true },
  { id: "lD", email: "user-3@example.com", admin: false },
];
/** The company that owns both schedules (the directory migration's main company). */
const COMPANY = "cmain0000000000000000000";
const ROWS: Record<string, { id: string; login: string; group: string }[]> = {
  public: [{ id: "puA", login: "lA", group: "pGa" }, { id: "puC", login: "lC", group: "pGc" }, { id: "puD", login: "lD", group: "pGb" }],
  s_b: [{ id: "buA", login: "lA", group: "bGa" }, { id: "buC", login: "lC", group: "bGc" }],
};

const ERASE_ONE = "sera00000000000000000000";
const ERASE_CA = "ceca00000000000000000000";
const ERASE_CO_ONE = "secb00000000000000000000";
const ERASE_CO = "ceco00000000000000000000";
const ERASE_CO_DONE = "seco00000000000000000000";

function resetSql(): string {
  const out = [`SET session_replication_role = replica`];
  for (const s of SCHEDULES.map((x) => x.schema)) {
    out.push(`DELETE FROM ${s}."users"`, `DELETE FROM ${s}."groups"`, `DELETE FROM ${s}."scheduling_preferences"`);
    const p = s === "public" ? "p" : "b";
    out.push(`INSERT INTO ${s}."groups" ("id","name","permissions","updatedAt") VALUES
      ('${p}Ga','Ga',ARRAY['users:edit','schedule:edit'],now()), ('${p}Gb','Gb',ARRAY['users:edit'],now()), ('${p}Gc','Gc',ARRAY['users:edit'],now())`);
    out.push(`INSERT INTO ${s}."scheduling_preferences" ("id") VALUES ('default')`);
    for (const r of ROWS[s]) {
      const l = LOGINS.find((x) => x.id === r.login)!;
      const cred = s === "public" ? `'${l.email}', 'h1'` : `NULL, NULL`; // only the first schedule mirrors credentials
      out.push(`INSERT INTO ${s}."users" ("id","name","groupId","loginId","email","passwordHash","updatedAt") VALUES ('${r.id}','${r.id}','${r.group}','${r.login}',${cred},now())`);
    }
  }
  out.push(`DELETE FROM public."backup_settings"`, `INSERT INTO public."backup_settings" ("id","updatedAt") VALUES ('default', now())`);
  out.push(`DELETE FROM yosched_dir."logins"`);
  for (const l of LOGINS) out.push(`INSERT INTO yosched_dir."logins" ("id","email","name","passwordHash","isServerAdmin") VALUES ('${l.id}','${l.email}','${l.id}','h1',${l.admin})`);
  out.push(`DELETE FROM yosched_dir."server_settings"`, `INSERT INTO yosched_dir."server_settings" ("id") VALUES ('default')`);
  // Card #671: lD (not a server administrator) and lA administer the company that owns s_b, so the
  // access actors run as a company administrator and deleteLogin's role cleanup has a row to remove.
  out.push(`DELETE FROM yosched_dir."company_admins"`, `DELETE FROM yosched_dir."access_log"`,
    `INSERT INTO yosched_dir."company_admins" ("companyId","loginId") VALUES ('${COMPANY}','lD'), ('${COMPANY}','lA')`);
  // Card #719: nothing deleted at the start of a run.
  out.push(`UPDATE yosched_dir."schedules" SET "deletedAt" = NULL, "deletedWithCompany" = false WHERE "deletedAt" IS NOT NULL OR "deletedWithCompany"`,
    `UPDATE yosched_dir."companies" SET "deletedAt" = NULL WHERE "deletedAt" IS NOT NULL`);
  // Card #719 2b: sera, a deleted schedule of the main company with a small storage area of its own, for
  // the erase actor; secb, the same under the deleted company ceca (a company erase's per-schedule
  // transaction); ceco, a deleted company whose only schedule is erased already (its final transaction).
  // The tombstones rebuild Tx1 inserts are removed (triggers are off here).
  out.push(`DELETE FROM yosched_dir."schedules" WHERE "status" = 'erased' AND "id" NOT IN ('${ERASE_ONE}', '${ERASE_CO_ONE}', '${ERASE_CO_DONE}')`);
  for (const id of [ERASE_ONE, ERASE_CO_ONE]) {
    const sc = `"s_${id}"`;
    out.push(`DROP SCHEMA IF EXISTS ${sc} CASCADE`, `CREATE SCHEMA ${sc}`,
      `CREATE TABLE ${sc}."groups" ("id" text PRIMARY KEY, "permissions" text[])`,
      `CREATE TABLE ${sc}."scheduling_preferences" ("id" text PRIMARY KEY)`,
      `CREATE TABLE ${sc}."users" ("id" text PRIMARY KEY, "groupId" text REFERENCES ${sc}."groups", "loginId" text, "isActive" boolean NOT NULL DEFAULT true)`,
      `INSERT INTO ${sc}."groups" VALUES ('g', ARRAY['users:edit'])`, `INSERT INTO ${sc}."users" VALUES ('u', 'g', 'lA', true)`);
  }
  out.push(`UPDATE yosched_dir."schedules" SET "status" = 'ready', "erasedAt" = NULL, "deletedAt" = now(), "deletedWithCompany" = false WHERE "id" = '${ERASE_ONE}'`,
    `UPDATE yosched_dir."schedules" SET "status" = 'ready', "erasedAt" = NULL, "deletedAt" = now(), "deletedWithCompany" = true WHERE "id" = '${ERASE_CO_ONE}'`,
    `UPDATE yosched_dir."schedules" SET "status" = 'erased', "erasedAt" = now(), "deletedAt" = now(), "deletedWithCompany" = true WHERE "id" = '${ERASE_CO_DONE}'`,
    `UPDATE yosched_dir."companies" SET "status" = 'active', "erasedAt" = NULL, "deletedAt" = now() WHERE "id" IN ('${ERASE_CA}', '${ERASE_CO}')`,
    `INSERT INTO yosched_dir."company_admins" ("companyId","loginId") VALUES ('${ERASE_CO}','lD')`);
  // Card #613 3a: no company frozen at the start of a run.
  out.push(`DELETE FROM yosched_dir."company_moves"`);
  out.push(`SET session_replication_role = origin`);
  return out.join(";\n");
}

let pg: TestPg;
/** r5: the locks the REAL replaceDirectory takes (lockForDirectoryReplace), recorded once. */
let realReplaceLocks: Step[] = [];
/** Card #613 3a: the locks the REAL first-run logins restore takes before the logins (restoreDirectoryFirstRun:
 *  lockDirectoryMeta, then lockAddresses), recorded once. */
let realFirstRunMetaLocks: Step[] = [];
const topo: Record<string, string[]> = {};
const conns: Client[] = [];
/** One private copy of the database with its own three connections. The sweeps share their pairs out over the lanes
 *  (locks, advisory ones included, never cross databases); a single scenario runs on the first. */
type Lane = { admin: Client; a: Client; b: Client; bPid: number };
const LANES = 4;
const lanes: Lane[] = [];
let bPid = 0;

const s = (label: string, sql: string): Step => ({ label, sql });
/** Card #613 3a: assertCompanyNotMoving (company-moves.ts), the statements it runs: the guard lock, then the read. */
const moveGuard = (company: string): Step[] => [
  s("ROW EXCLUSIVE company_moves (guard)", COMPANY_MOVES_GUARD_LOCK_SQL),
  s("company frozen?", fill(MOVE_OF_COMPANY_SQL, company)),
];
/** Card #670: a Users-page or group save first takes the users lock, then reads the users-administrator check.
 *  Only in r5 (today's order); r3 and r4 keep the writers as they were, so they still reproduce #4010 and #4023. */
const usersCheck = (v: Variant, schema: string): Step[] => v !== "r5" ? [] : [
  s(`SHARE ROW EXCLUSIVE ${schema}.users (card #670)`, `LOCK TABLE "${schema}"."users" IN SHARE ROW EXCLUSIVE MODE`),
  s(`admin check read ${schema}`, `SELECT u."id", u."isActive", g."permissions" FROM "${schema}"."users" u JOIN "${schema}"."groups" g ON g."id" = u."groupId"`),
];
/** Card #671: a manage-access change on s_b by the company administrator lD, in the statements
 *  changeAccess runs (src/lib/directory/access.ts): the users lock, the actor's login FOR SHARE, the
 *  epoch, the company role FOR SHARE, then the write and its access_log row. */
function accessChange(action: "grant" | "revoke"): Actor {
  const sb = SCHEDULES[0];
  const steps: Step[] = [
    s(`SHARE ROW EXCLUSIVE ${sb.schema}.users`, `LOCK TABLE "${sb.schema}"."users" IN SHARE ROW EXCLUSIVE MODE`),
    s("actor login FOR SHARE", `SELECT "sessionVersion", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = 'lD' FOR SHARE`),
    s("epoch", `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`),
    s("deleted? (card #719)", `SELECT (sc."deletedAt" IS NOT NULL OR c."deletedAt" IS NOT NULL) AS d FROM yosched_dir."schedules" sc
      JOIN yosched_dir."companies" c ON c."id" = sc."companyId" WHERE sc."id" = '${sb.id}'`),
    s("company role FOR SHARE", `SELECT 1 FROM yosched_dir."company_admins" ca JOIN yosched_dir."companies" c ON c."id" = ca."companyId"
      JOIN yosched_dir."schedules" sc ON sc."companyId" = c."id" WHERE sc."id" = '${sb.id}' AND ca."loginId" = 'lD' AND c."status" = 'active' FOR SHARE OF ca`),
  ];
  if (action === "revoke") {
    steps.push(
      s("target row", `SELECT "id", "isActive", "groupId" FROM "${sb.schema}"."users" WHERE "loginId" = 'lA' LIMIT 1`),
      s(`admin check read ${sb.schema}`, `SELECT u."id", u."isActive", g."permissions" FROM "${sb.schema}"."users" u JOIN "${sb.schema}"."groups" g ON g."id" = u."groupId"`),
      s("UPDATE users row inactive (deferred row check)", `UPDATE "${sb.schema}"."users" SET "isActive" = false, "updatedAt" = now() WHERE "id" = 'buA'`));
  } else {
    steps.push(
      s("target row", `SELECT "id", "isActive", "groupId" FROM "${sb.schema}"."users" WHERE "loginId" = 'lD' LIMIT 1`),
      s("target login FOR KEY SHARE", `SELECT "id", "name" FROM yosched_dir."logins" WHERE "id" = 'lD' FOR KEY SHARE`),
      s("group read", `SELECT "id", "name" FROM "${sb.schema}"."groups" WHERE "id" = 'bGb'`),
      // changeAccess inserts when the target row read found nothing and updates it otherwise; both
      // branches in one statement, so a second grant that waited on the users lock takes the update.
      s("INSERT or UPDATE users row (deferred row check)", `WITH upd AS (UPDATE "${sb.schema}"."users" SET "isActive" = true, "updatedAt" = now() WHERE "loginId" = 'lD' RETURNING 1)
        INSERT INTO "${sb.schema}"."users" ("id","name","groupId","loginId","isActive","updatedAt") SELECT 'buD','buD','bGb','lD',true,now() WHERE NOT EXISTS (SELECT 1 FROM upd)`));
  }
  steps.push(s("INSERT access_log", `INSERT INTO yosched_dir."access_log" ("id","actorLoginId","scheduleId","targetLoginId","action") VALUES (md5(random()::text),'lD','${sb.id}','${action === "grant" ? "lD" : "lA"}','${action}')`));
  return { name: `access ${action} (s_b, company admin)`, scheduleWriter: true, steps };
}
/** Card #683: renameSchedule, in the statements it runs on its own client (src/lib/directory/rename.ts):
 *  the schedules table, the row, the schedule addresses, the actor's login with the session recheck,
 *  the company check, then the update (its trigger writes schedule_addresses). */
function renameScheduleActor(): Actor {
  const sb = SCHEDULES[0];
  return { name: "renameSchedule (s_b)", steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    s("schedule row FOR UPDATE", `SELECT "companyId", "status", "slug", "name" FROM yosched_dir."schedules" WHERE "id" = '${sb.id}' FOR UPDATE`),
    s("ROW EXCLUSIVE schedule_addresses", `LOCK TABLE yosched_dir."schedule_addresses" IN ROW EXCLUSIVE MODE`),
    ...moveGuard(COMPANY),
    s("actor login FOR KEY SHARE", `SELECT "sessionVersion" FROM yosched_dir."logins" WHERE "id" = 'lC' FOR KEY SHARE`),
    s("epoch", `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`),
    s("may manage the company FOR KEY SHARE", `${CAN_MANAGE_COMPANY_SQL.replace("$1", "'lC'").replace("$2", `'${COMPANY}'`)} FOR KEY SHARE OF l`),
    s("UPDATE schedule slug (trigger → schedule_addresses)", `UPDATE yosched_dir."schedules" SET "slug" = CASE WHEN "slug" LIKE '%-x' THEN left("slug", -2) ELSE "slug" || '-x' END, "updatedAt" = now() WHERE "id" = '${sb.id}'`),
  ] };
}
/** Card #686: two schedules a rebuild left 'rebuilding' (their storage areas don't exist): one the flip
 *  actor finishes, one the discard actor removes (and puts back, so every run finds it). */
const REBUILD_FLIP = "srf0000000000000000000ff";
const REBUILD_DISCARD = "srd0000000000000000000dd";
const recheckAdmin = (login: string): Step[] => [
  s("actor login FOR KEY SHARE (recheck)", `SELECT "sessionVersion", "isServerAdmin", "name", "email" FROM yosched_dir."logins" WHERE "id" = '${login}' FOR KEY SHARE`),
  s("epoch", `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`),
];
/** Card #760: the first-run guard after the schedules lock (assertFirstRunClosed): the ready list, then the
 *  one ready schedule's rows. Modeled at its widest: it always counts the first schedule's tables. */
const firstRunGuard: Step[] = [
  s("first-run: ready schedules", FIRST_RUN_READY_SQL),
  s("first-run: count public's users, staff, assignments", scheduleRowsSql("public")),
];
/** Card #686: rebuild Tx1 (src/lib/directory/rebuild.ts insertMissing): its exported lock list, the
 *  first-run read, the actor's recheck, the reads, then the inserts (their triggers claim addresses),
 *  a recreated company's administrator, and the address invariant. */
function rebuildTx1Actor(): Actor {
  return { name: "rebuild Tx1", steps: [
    ...REBUILD_TX1_LOCKS.map((l) => s(l.label, l.sql)),
    ...firstRunGuard,
    ...recheckAdmin("lC"),
    s("reads", `SELECT (SELECT count(*) FROM yosched_dir."companies") + (SELECT count(*) FROM yosched_dir."company_addresses")
      + (SELECT count(*) FROM yosched_dir."schedules") + (SELECT count(*) FROM yosched_dir."schedule_addresses") + (SELECT count(*) FROM pg_namespace)`),
    s("INSERT company (trigger → company_addresses)", `INSERT INTO yosched_dir."companies" ("id","slug","name","status","updatedAt") VALUES (md5(random()::text), 'r' || md5(random()::text), 'Rebuilt', 'active', now())`),
    s("INSERT schedule rebuilding (trigger → schedule_addresses)", `INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt")
      SELECT x, '${COMPANY}', 'r' || x, 'Rebuilt', 's_' || x, 'rebuilding', now() FROM (SELECT substr(md5(random()::text), 1, 24) AS x) t`),
    s("INSERT retired schedule address", `INSERT INTO yosched_dir."schedule_addresses" ("companyId","slug","scheduleId","live") VALUES ('${COMPANY}', 'old-' || md5(random()::text), '${REBUILD_FLIP}', false)`),
    s("company admins' logins FOR KEY SHARE", `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY(ARRAY['lD']) ORDER BY "id" FOR KEY SHARE`),
    s("INSERT company admin", `INSERT INTO yosched_dir."company_admins" ("companyId","loginId","createdBy") SELECT "id", 'lD', 'lC' FROM yosched_dir."companies" WHERE "name" = 'Rebuilt' ON CONFLICT DO NOTHING`),
    // Card #719 2b: the tombstones of a format-7 file (insertTombstones: a savepoint per insert).
    s("INSERT tombstone (savepoint; triggers → schedule_addresses, keep_erased)", `SAVEPOINT tombstone; INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","deletedAt","erasedAt","updatedAt")
      SELECT x, '${COMPANY}', 't' || x, 'Tomb', 's_' || x, 'erased', now(), now(), now() FROM (SELECT 'st' || substr(md5(random()::text), 1, 22) AS x) t; RELEASE SAVEPOINT tombstone`),
    s("address invariant", `SELECT count(*) FROM yosched_dir."companies" c WHERE NOT EXISTS (SELECT 1 FROM yosched_dir."company_addresses" a WHERE a."companyId" = c."id" AND a."live")`),
  ] };
}
/** Card #686: the ready flip of a rebuilt schedule (provision.ts readyFlip with expected 'rebuilding'
 *  and the server-admin recheck). Its writes into the new schedule's own tables touch nothing shared;
 *  the status stays (so every run finds the row) while the row is written. */
function rebuildFlipActor(): Actor {
  return { name: "rebuild flip", steps: [
    s("first-run lock", FIRST_RUN_LOCK_SQL),
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    s("row FOR UPDATE", `SELECT "status" FROM yosched_dir."schedules" WHERE "id" = '${REBUILD_FLIP}' FOR UPDATE`),
    ...firstRunGuard,
    ...recheckAdmin("lC"),
    s("may manage the company FOR KEY SHARE", `${CAN_MANAGE_COMPANY_ANY_SQL.replace("$1", "'lC'").replace("$2", `'${COMPANY}'`)} FOR KEY SHARE OF l`),
    s("linked logins FOR KEY SHARE", `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY(ARRAY['lC']) ORDER BY "id" FOR KEY SHARE`),
    s("UPDATE row (the flip)", `UPDATE yosched_dir."schedules" SET "updatedAt" = now() WHERE "id" = '${REBUILD_FLIP}'`),
  ] };
}
/** Card #686: discardRebuilding: the schedules lock, the row, the recheck, the storage area, then the
 *  row (its addresses go by cascade). Put back in the same transaction so every run finds it. */
function rebuildDiscardActor(): Actor {
  return { name: "rebuild discard", steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    s("row FOR UPDATE", `SELECT "status", "schemaName" FROM yosched_dir."schedules" WHERE "id" = '${REBUILD_DISCARD}' FOR UPDATE`),
    ...recheckAdmin("lC"),
    s("DROP SCHEMA", `DROP SCHEMA IF EXISTS "s_${REBUILD_DISCARD}" CASCADE`),
    s("DELETE row (cascade → schedule_addresses)", `DELETE FROM yosched_dir."schedules" WHERE "id" = '${REBUILD_DISCARD}'`),
    s("INSERT row back (trigger → schedule_addresses)", `INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES ('${REBUILD_DISCARD}','${COMPANY}','rd','RD','s_${REBUILD_DISCARD}','rebuilding',now())`),
  ] };
}
/** Card #613 3a: the ready flip of a NEW schedule (provision.ts readyFlip, expected "provisioning"): as the
 *  rebuild flip, plus the company's move read under the guard lock right after the row. */
function newScheduleFlipActor(): Actor {
  return { name: "new schedule flip", steps: [
    s("first-run lock", FIRST_RUN_LOCK_SQL),
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    s("row FOR UPDATE", `SELECT "status" FROM yosched_dir."schedules" WHERE "id" = '${REBUILD_FLIP}' FOR UPDATE`),
    ...moveGuard(COMPANY),
    ...firstRunGuard,
    s("may manage the company FOR KEY SHARE", `${CAN_MANAGE_COMPANY_SQL.replace("$1", "'lC'").replace("$2", `'${COMPANY}'`)} FOR KEY SHARE OF l`),
    s("linked logins FOR KEY SHARE", `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY(ARRAY['lC']) ORDER BY "id" FOR KEY SHARE`),
    s("UPDATE row (the flip)", `UPDATE yosched_dir."schedules" SET "updatedAt" = now() WHERE "id" = '${REBUILD_FLIP}'`),
  ] };
}
/** Card #613 3a: freezeCompany and unfreezeCompany (company-moves.ts): a dirWrite with moves "change" (SHARE ROW
 *  EXCLUSIVE company_moves in its plan), then the reads and the row. The gates of the company's schedules are
 *  held exclusive first, outside the database order. "Already frozen" answers 409 in the real code; here the
 *  insert skips it, so a run never fails on it. */
function freezeActor(v: Variant): Actor {
  return dirWriter(v, "freezeCompany", { logins: ["lC"], moves: "change", write: [
    s("company read", `SELECT "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = '${COMPANY}'`),
    s("its schedules", `SELECT "id", "status" FROM yosched_dir."schedules" WHERE "companyId" = '${COMPANY}' AND "status" <> 'erased' ORDER BY "id"`),
    s("already frozen?", `SELECT "companyId" FROM yosched_dir."company_moves" WHERE "companyId" = '${COMPANY}'`),
    s("the other server", `SELECT "name", "address" FROM yosched_dir."other_servers" WHERE "id" = 'os-harness'`),
    s("INSERT the move", `INSERT INTO yosched_dir."company_moves" ("companyId", "toName", "toAddress", "updatedAt") VALUES ('${COMPANY}', 'H', 'https://harness.example.com', now()) ON CONFLICT DO NOTHING`),
  ] });
}
function unfreezeActor(v: Variant): Actor {
  return dirWriter(v, "unfreezeCompany", { logins: ["lC"], moves: "change", write: [
    s("the move", `SELECT "movedAt", "updatedAt" FROM yosched_dir."company_moves" WHERE "companyId" = '${COMPANY}'`),
    s("DELETE the move", `DELETE FROM yosched_dir."company_moves" WHERE "companyId" = '${COMPANY}'`),
  ] });
}
/** Card #760: the lock sequence of the directory migration 20261212000000_retire_mirrors_753 (and any dir
 *  migration of its shape): the schedules table SHARE, then each ready schedule's groups,
 *  scheduling_preferences and users (schedule id order, public included), then logins and server_settings. */
function dirMigrationActor(): Actor {
  const steps: Step[] = [s("SHARE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN SHARE MODE`)];
  for (const sc of SCHEDULES) for (const t of ["groups", "scheduling_preferences", "users"]) {
    steps.push(s(`ACCESS EXCLUSIVE ${sc.schema}.${t}`, `LOCK TABLE "${sc.schema}"."${t}" IN ACCESS EXCLUSIVE MODE`));
  }
  steps.push(s("ACCESS EXCLUSIVE logins", `LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`),
    s("ACCESS EXCLUSIVE server_settings", `LOCK TABLE yosched_dir."server_settings" IN ACCESS EXCLUSIVE MODE`));
  return { name: "dir migration (retire mirrors)", steps };
}
/** Card #760: the ready flip as 0.688.0 ran it: the first schedule's tables (ACCESS SHARE) BEFORE the
 *  schedules table. Kept to prove the harness finds the deadlock the new order removes. */
function oldFlipActor(): Actor {
  return { name: "old flip (0.688.0)", steps: [
    ...["staff", "assignments", "users"].map((t) => s(`ACCESS SHARE public.${t}`, `LOCK TABLE public."${t}" IN ACCESS SHARE MODE`)),
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    s("row FOR UPDATE", `SELECT "status" FROM yosched_dir."schedules" WHERE "id" = '${REBUILD_FLIP}' FOR UPDATE`),
    s("UPDATE row (the flip)", `UPDATE yosched_dir."schedules" SET "updatedAt" = now() WHERE "id" = '${REBUILD_FLIP}'`),
  ] };
}
/** Card #760: a company import's final transaction (company-package.ts): the first-run lock, the schedules
 *  table, the guard, its schedule rows and company FOR UPDATE, the importer's login, then the writes. */
function companyImportFinalActor(): Actor {
  return { name: "company import final tx", steps: [
    s("first-run lock", FIRST_RUN_LOCK_SQL),
    s("ROW EXCLUSIVE yosched_dir.schedules", `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`),
    ...firstRunGuard,
    s("rows FOR UPDATE", `SELECT "id", "status" FROM yosched_dir."schedules" WHERE "id" = ANY(ARRAY['${REBUILD_FLIP}']) ORDER BY "id" FOR UPDATE`),
    s("company FOR UPDATE", `SELECT "status" FROM yosched_dir."companies" WHERE "id" = '${COMPANY}' FOR UPDATE`),
    s("importer login FOR KEY SHARE", `SELECT 1 FROM yosched_dir."logins" WHERE "id" = 'lC' AND "isServerAdmin" FOR KEY SHARE`),
    s("UPDATE company", `UPDATE yosched_dir."companies" SET "updatedAt" = now() WHERE "id" = '${COMPANY}'`),
    s("may manage the company FOR KEY SHARE", `${CAN_MANAGE_COMPANY_ANY_SQL.replace("$1", "'lC'").replace("$2", `'${COMPANY}'`)} FOR KEY SHARE OF l`),
    s("UPDATE row (the flip)", `UPDATE yosched_dir."schedules" SET "updatedAt" = now() WHERE "id" = '${REBUILD_FLIP}'`),
  ] };
}
/** Card #760: the first-run ("initial") restore of the first schedule: the first-run lock, then its tables
 *  one by one in the restore's order, the fill, then the logins it links. */
function initialRestoreActor(): Actor {
  const steps = [s("first-run lock", FIRST_RUN_LOCK_SQL),
    ...topo.public.map((t) => s(`ACCESS EXCLUSIVE public.${t}`, `LOCK TABLE public."${t}" IN ACCESS EXCLUSIVE MODE`))];
  steps.push(s("fill users", `UPDATE public."users" SET "updatedAt" = now()`),
    s("reconcile: logins sessionVersion + 1", `UPDATE yosched_dir."logins" SET "sessionVersion" = "sessionVersion" + 1 WHERE "id" IN (SELECT "loginId" FROM public."users" WHERE "loginId" IS NOT NULL)`));
  return { name: "initial restore (public)", restore: true, steps };
}
/** Card #719: a second company with one ready schedule (no storage area), for the company delete and
 *  restore actors; and the statements of src/lib/directory/delete.ts (its exported SQL), with the
 *  parameters filled in. */
const DEL_COMPANY = "cdel000000000000000000cc";
const DEL_SCHEDULE = "sdel000000000000000000dd";
const fill = (sql: string, ...p: string[]) => p.reduce((q, v, i) => q.split(`$${i + 1}`).join(`'${v}'`), sql);
/** Step 4 of a delete: ACCESS SHARE on the checked tables of every ready schedule, in id order (the
 *  schedules without a storage area have none), each schedule's in DIR_TOUCHED_TABLES order. */
const deleteCheckedTables = (): Step[] => [
  s("ready schedules", DELETE_SQL.readySchedules),
  ...SCHEDULES.flatMap((sc) => DIR_TOUCHED_TABLES.map((t) => s(`ACCESS SHARE ${sc.schema}.${t}`, `LOCK TABLE "${sc.schema}"."${t}" IN ACCESS SHARE MODE`))),
];
const deleteRecheck = (login: string): Step[] => [
  s("actor login FOR KEY SHARE", fill(DELETE_SQL.actorLogin, login)),
  s("epoch", DELETE_SQL.epoch),
];
const deleteAssert: Step[] = [s("advisory", ADVISORY), s("assert", DELETE_SQL.assert)];
function deleteScheduleActor(): Actor {
  const sb = SCHEDULES[0];
  return { name: "deleteSchedule (s_b)", scheduleWriter: true, steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", DELETE_SQL.lockSchedules),
    s("schedule row FOR UPDATE", fill(DELETE_SQL.scheduleForUpdate, sb.id)),
    ...deleteCheckedTables(),
    ...moveGuard(COMPANY),
    ...deleteRecheck("lC"),
    s("may manage the company FOR KEY SHARE", `${CAN_MANAGE_COMPANY_SQL.replace("$1", "'lC'").replace("$2", `'${COMPANY}'`)} FOR KEY SHARE OF l`),
    s("company deleted?", `SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir."companies" WHERE "id" = '${COMPANY}'`),
    s("UPDATE schedule deletedAt (trigger reads companies)", fill(DELETE_SQL.deleteSchedule, sb.id)),
    ...deleteAssert,
  ] };
}
function restoreScheduleActor(): Actor {
  const sb = SCHEDULES[0];
  return { name: "restoreSchedule (s_b)", steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", DELETE_SQL.lockSchedules),
    s("company row FOR SHARE", fill(DELETE_SQL.companyForShare, COMPANY)),
    s("schedule row FOR UPDATE", fill(DELETE_SQL.scheduleForUpdate, sb.id)),
    ...moveGuard(COMPANY),
    ...deleteRecheck("lC"),
    s("UPDATE schedule restored", fill(DELETE_SQL.restoreSchedule, sb.id)),
  ] };
}
function deleteCompanyActor(): Actor {
  return { name: "deleteCompany (cdel)", scheduleWriter: true, steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", DELETE_SQL.lockSchedules),
    s("ROW EXCLUSIVE yosched_dir.companies", DELETE_SQL.lockCompanies),
    s("company row FOR UPDATE", fill(DELETE_SQL.companyForUpdate, DEL_COMPANY)),
    s("its schedule rows FOR UPDATE", fill(DELETE_SQL.companySchedulesForUpdate, DEL_COMPANY)),
    ...deleteCheckedTables(),
    ...moveGuard(DEL_COMPANY),
    ...deleteRecheck("lC"),
    s("UPDATE company deletedAt (trigger)", fill(DELETE_SQL.deleteCompany, DEL_COMPANY)),
    s("UPDATE its schedules deletedAt (trigger)", fill(DELETE_SQL.deleteCompanySchedules, DEL_COMPANY)),
    ...deleteAssert,
  ] };
}
function restoreCompanyActor(): Actor {
  return { name: "restoreCompany (cdel)", steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", DELETE_SQL.lockSchedules),
    s("ROW EXCLUSIVE yosched_dir.companies", DELETE_SQL.lockCompanies),
    s("company row FOR UPDATE", fill(DELETE_SQL.companyForUpdate, DEL_COMPANY)),
    s("its schedule rows FOR UPDATE", fill(DELETE_SQL.companySchedulesForUpdate, DEL_COMPANY)),
    ...moveGuard(DEL_COMPANY),
    ...deleteRecheck("lC"),
    s("UPDATE company restored", fill(DELETE_SQL.restoreCompany, DEL_COMPANY)),
    s("UPDATE its schedules restored", fill(DELETE_SQL.restoreCompanySchedules, DEL_COMPANY)),
  ] };
}
/** Card #719 2b: erasing one schedule (src/lib/directory/erase.ts, one transaction; the process gates and
 *  the provisioning lock come first, outside the database order): its exported statements in order. */
/** The real statement, failing (22012) when it changes no row: a run must really erase, never pass vacuously. */
const once = (update: string) => `WITH u AS (${update} RETURNING 1) SELECT 1 / (SELECT count(*) FROM u)::int`;
function eraseScheduleTx(name: string, id: string, company: string): Actor {
  return { name, scheduleWriter: true, steps: [
    s("SHARE ROW EXCLUSIVE yosched_dir.schedules", ERASE_SQL.lockSchedules),
    s("its company id", `SELECT "companyId" FROM yosched_dir."schedules" WHERE "id" = '${id}'`),
    s("company row FOR SHARE", fill(ERASE_SQL.companyForShare, company)),
    s("schedule row FOR UPDATE", fill(ERASE_SQL.scheduleForUpdate, id)),
    ...moveGuard(company),
    s("actor login FOR KEY SHARE", fill(ERASE_SQL.actorLogin, "lC")),
    s("epoch", ERASE_SQL.epoch),
    s("UPDATE schedule erased (triggers)", once(fill(ERASE_SQL.eraseSchedule, id))),
    s("DROP SCHEMA (its tables ACCESS EXCLUSIVE)", dropSchemaSql(id, `s_${id}`)),
    s("advisory", ERASE_SQL.serverAdminsLock),
    s("assert", ERASE_SQL.assert),
  ] };
}
function eraseCompanyFinalActor(): Actor {
  return { name: "eraseCompany final (ceco)", scheduleWriter: true, steps: [
    s("SHARE ROW EXCLUSIVE yosched_dir.schedules", ERASE_SQL.lockSchedules),
    s("ROW EXCLUSIVE yosched_dir.companies", ERASE_SQL.lockCompanies),
    s("company row FOR UPDATE", fill(ERASE_SQL.companyForUpdate, ERASE_CO)),
    s("its schedule rows FOR UPDATE", fill(ERASE_SQL.companySchedulesForUpdate, ERASE_CO)),
    ...moveGuard(ERASE_CO),
    s("actor login FOR KEY SHARE", fill(ERASE_SQL.actorLogin, "lC")),
    s("epoch", ERASE_SQL.epoch),
    s("DELETE its administrators", fill(ERASE_SQL.deleteCompanyAdmins, ERASE_CO)),
    s("UPDATE company erased (trigger reads its schedules)", once(fill(ERASE_SQL.eraseCompany, ERASE_CO))),
    s("advisory", ERASE_SQL.serverAdminsLock),
    s("assert", ERASE_SQL.assert),
  ] };
}
/** Card #719 2b: the writers that lock the tables of every READY schedule, with the list read inside the
 *  transaction (a deleted schedule is still ready underneath, so the one being erased is on it until the
 *  erase commits). The static actors above lock a fixed list; these read it as the real code does, so a
 *  list read before an erase's commit and a lock taken after it (42P01) shows as a finding. */
const freshLocks = (mode: string, logins: string[]): Step => s(`${mode} the DIR_TOUCHED tables of every ready schedule (list read now)`, `DO $$ DECLARE r record; t text; BEGIN
  FOR r IN SELECT "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id" LOOP
    FOREACH t IN ARRAY ARRAY[${DIR_TOUCHED_TABLES.map((t) => `'${t}'`).join(",")}] LOOP
      IF to_regclass(format('%I.%I', r."schemaName", t)) IS NOT NULL THEN EXECUTE format('LOCK TABLE %I.%I IN ${mode} MODE', r."schemaName", t); END IF;
    END LOOP;
  END LOOP;
  ${logins.length ? `FOR r IN SELECT "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id" LOOP
    IF to_regclass(format('%I."users"', r."schemaName")) IS NOT NULL THEN
      EXECUTE format('SELECT 1 FROM %I."users" WHERE "loginId" = ANY(ARRAY[${logins.map((l) => `''${l}''`).join(",")}]) ORDER BY "id" FOR UPDATE', r."schemaName");
    END IF;
  END LOOP;` : ""}
END $$`);
function dirWriteFreshActor(): Actor {
  return { name: "dirWrite, fresh ready list (recordFailedAttempt lD)", steps: [
    s("SHARE yosched_dir.schedules", SCHEDULES_SHARE_LOCK_SQL),
    freshLocks("ROW EXCLUSIVE", ["lD"]),
    lockLogins(["lD"]),
    s("UPDATE login", `UPDATE yosched_dir."logins" SET "failedAttempts" = "failedAttempts" + 1 WHERE "id" = 'lD'`),
  ] };
}
function deleteScheduleFreshActor(): Actor {
  const sb = SCHEDULES[0];
  return { name: "deleteSchedule (s_b), fresh ready list", scheduleWriter: true, steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", DELETE_SQL.lockSchedules),
    s("schedule row FOR UPDATE", fill(DELETE_SQL.scheduleForUpdate, sb.id)),
    freshLocks("ACCESS SHARE", []),
    ...moveGuard(COMPANY),
    ...deleteRecheck("lC"),
    s("UPDATE schedule deletedAt (trigger reads companies)", fill(DELETE_SQL.deleteSchedule, sb.id)),
    ...deleteAssert,
  ] };
}
const lockTouched = (mode: string): Step[] =>
  SCHEDULES.flatMap((sc) => topo[sc.schema].filter((t) => DIR_TOUCHED.has(t)).map((t) => s(`${mode} ${sc.schema}.${t}`, `LOCK TABLE "${sc.schema}"."${t}" IN ${mode} MODE`)));
const lockLogins = (ids: string[]): Step => s(`logins ${ids.join(",")} FOR UPDATE`, `SELECT 1 FROM yosched_dir."logins" WHERE "id" = ANY(ARRAY[${[...ids].sort().map((i) => `'${i}'`).join(",")}]) ORDER BY "id" FOR UPDATE`);

/** Card #613 3a: a guarded dirWrite (r5, today's code) takes the company_moves lock in its plan (moves "guard"),
 *  then reads the company's move first thing in its write (assertCompanyNotMoving takes the lock again: a no-op). */
const guardIn = (v: Variant): { moves?: "guard" } => (v === "r5" ? { moves: "guard" } : {});
const guardRead = (v: Variant, company: string): Step[] => (v === "r5" ? moveGuard(company) : []);
/** A directory writer (dirWrite) in the given lock order. */
function dirWriter(v: Variant, name: string, o: { guarded?: boolean; logins: string[]; companies?: string[]; moves?: "guard" | "change"; write: Step[] }): Actor {
  const steps: Step[] = [];
  if (v === "r3") {
    if (o.guarded) steps.push(s("advisory", ADVISORY));
    steps.push(s("ROW EXCLUSIVE public.users", `LOCK TABLE public."users" IN ROW EXCLUSIVE MODE`), lockLogins(o.logins));
  } else if (v === "r4") {
    steps.push(...lockTouched("ROW EXCLUSIVE"), lockLogins(o.logins), s("advisory", ADVISORY));
  } else {
    // r5: the statements the REAL dirWrite runs (src/lib/directory/dir-write.ts), not a copy: first the
    // SHARE lock on the directory's schedules table (planSchedules, S3b), then the plan.
    steps.push(s("SHARE yosched_dir.schedules", SCHEDULES_SHARE_LOCK_SQL));
    steps.push(...dirWritePlan({ logins: o.logins, guarded: o.guarded, companies: o.companies, moves: o.moves },
      SCHEDULES.map((sc) => ({ id: sc.id, schemaName: sc.schema, tables: [...DIR_TOUCHED_TABLES] }))));
  }
  steps.push(...o.write);
  return { name, steps };
}

function scheduleRestore(schema: string, v: Variant = "r5"): Actor {
  // Card #760: today's restoreBackup takes the first-run lock before its tables (r5 only; r3/r4 as they were).
  const steps = [...(v === "r5" ? [s("first-run lock", FIRST_RUN_LOCK_SQL)] : []),
    ...topo[schema].map((t) => s(`ACCESS EXCLUSIVE ${schema}.${t}`, `LOCK TABLE "${schema}"."${t}" IN ACCESS EXCLUSIVE MODE`))];
  steps.push(s("reconcile: logins sessionVersion + 1", `${MIRROR_ON}; UPDATE yosched_dir."logins" SET "sessionVersion" = "sessionVersion" + 1 WHERE "id" IN (SELECT "loginId" FROM "${schema}"."users" WHERE "loginId" IS NOT NULL)`));
  if (schema === "public") {
    steps.push(s("rebuild the credential mirror", `UPDATE public."users" u SET "sessionVersion" = l."sessionVersion" FROM yosched_dir."logins" l WHERE l."id" = u."loginId"`));
  }
  steps.push(s("assert (advisory)", `${MIRROR_OFF}; ${ASSERT}`));
  if (schema === "public") {
    steps.push(s("server_settings := stricter of file and current", `${MIRROR_ON}; UPDATE yosched_dir."server_settings" SET "deviceTrustDays" = least("deviceTrustDays", 30); UPDATE public."scheduling_preferences" SET "deviceTrustDays" = (SELECT "deviceTrustDays" FROM yosched_dir."server_settings"); ${MIRROR_OFF}`));
  }
  return { name: `restore ${schema}`, restore: true, steps };
}

function replaceDirectory(v: Variant): Actor {
  const steps: Step[] = v === "r3"
    ? SCHEDULES.map((sc) => s(`SHARE ROW EXCLUSIVE ${sc.schema}.users`, `LOCK TABLE "${sc.schema}"."users" IN SHARE ROW EXCLUSIVE MODE`))
    : v === "r4" ? lockTouched("SHARE ROW EXCLUSIVE") : [...realReplaceLocks];
  if (v !== "r5") steps.push(s("ACCESS EXCLUSIVE logins", `LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`));
  steps.push(s("replace logins", `${MIRROR_ON}; CREATE TEMP TABLE snap ON COMMIT DROP AS SELECT * FROM yosched_dir."logins"; DELETE FROM yosched_dir."logins";
    INSERT INTO yosched_dir."logins" SELECT * FROM snap; UPDATE yosched_dir."logins" SET "sessionVersion" = "sessionVersion" + 1`));
  for (const sc of SCHEDULES) {
    steps.push(s(`relink ${sc.schema}.users`, `CREATE TEMP TABLE links_${sc.schema} ON COMMIT DROP AS SELECT "id", "loginId" FROM "${sc.schema}"."users" WHERE "loginId" IS NOT NULL;
      UPDATE "${sc.schema}"."users" SET "loginId" = NULL WHERE "loginId" IS NOT NULL;
      UPDATE "${sc.schema}"."users" u SET "loginId" = k."loginId" FROM links_${sc.schema} k WHERE u."id" = k."id"`));
    if (sc.schema === "public") steps.push(s("rebuild the credential mirror", `UPDATE public."users" u SET "sessionVersion" = l."sessionVersion" FROM yosched_dir."logins" l WHERE l."id" = u."loginId"`));
  }
  steps.push(s("server_settings from the file", `UPDATE yosched_dir."server_settings" SET "deviceTrustDays" = 30; UPDATE public."scheduling_preferences" SET "deviceTrustDays" = 30`));
  steps.push(s("rotate the epoch", `INSERT INTO yosched_dir."auth_state" ("id","epoch","updatedAt") VALUES ('default', md5(random()::text), now()) ON CONFLICT ("id") DO UPDATE SET "epoch" = EXCLUDED."epoch"`));
  steps.push(s("assert (advisory)", `${MIRROR_OFF}; ${ASSERT}`));
  return { name: "replaceDirectory", restore: true, steps };
}

function actors(v: Variant): Actor[] {
  return [
    scheduleRestore("public", v),
    scheduleRestore("s_b", v),
    replaceDirectory(v),
    dirWriter(v, "saveServerSecurity", { logins: ["lC"],
      write: [s("UPDATE server_settings (mirror → scheduling_preferences)", `UPDATE yosched_dir."server_settings" SET "requireTotp" = NOT "requireTotp", "updatedAt" = now()`)] }),
    dirWriter(v, "setOwnPassword", { logins: ["lA"],
      write: [s("UPDATE login (mirror → users)", `UPDATE yosched_dir."logins" SET "passwordHash" = 'h2', "mustChangePassword" = false, "sessionVersion" = "sessionVersion" + 1 WHERE "id" = 'lA'`)] }),
    dirWriter(v, "adminSetEmail", { logins: ["lA", "lC"],
      write: [s("UPDATE login (mirror → users)", `UPDATE yosched_dir."logins" SET "email" = 'user-9@example.com', "sessionVersion" = "sessionVersion" + 1 WHERE "id" = 'lA'`)] }),
    dirWriter(v, "setServerAdmin(false)", { guarded: true, logins: ["lA", "lC"],
      write: [s("count others", `SELECT count(*) FROM yosched_dir."logins" WHERE "isServerAdmin" AND "id" <> 'lA'`),
        s("UPDATE login (deferred revoke check)", `UPDATE yosched_dir."logins" SET "isServerAdmin" = false WHERE "id" = 'lA'`)] }),
    dirWriter(v, "deleteLogin", { guarded: true, logins: ["lA", "lC"],
      write: [s("count others", `SELECT count(*) FROM yosched_dir."logins" WHERE "isServerAdmin" AND "id" <> 'lA'`),
        s("DELETE company roles of lA", `DELETE FROM yosched_dir."company_admins" WHERE "loginId" = 'lA'`),
        s("DELETE login (mirror → users; deferred delete check; deferred role cleanup)", `DELETE FROM yosched_dir."logins" WHERE "id" = 'lA'`)] }),
    // enrollOwnTotp, disableOwnTotp, adminSetPassword, adminResetTotp and clearFailedAttempts have
    // setOwnPassword's shape (one login's mirrored columns); these two have their own.
    dirWriter(v, "setServerAdmin(true)", { logins: ["lC", "lD"],
      write: [s("UPDATE login (no mirrored column)", `UPDATE yosched_dir."logins" SET "isServerAdmin" = true WHERE "id" = 'lD'`)] }),
    dirWriter(v, "createLogin", { logins: ["lC"],
      write: [s("INSERT login (mirror finds no row)", `INSERT INTO yosched_dir."logins" ("id","email","name","passwordHash","mustChangePassword") VALUES ('lN','user-8@example.com','lN','h1',true) ON CONFLICT ("id") DO NOTHING`)] }),
    dirWriter(v, "recordFailedAttempt", { logins: ["lA"],
      write: [s("UPDATE login (mirror → users)", `UPDATE yosched_dir."logins" SET "failedAttempts" = "failedAttempts" + 1 WHERE "id" = 'lA'`)] }),
    { name: "users edit: a server admin's group (public)", scheduleWriter: true, steps: [...usersCheck(v, "public"), s("UPDATE users row (deferred row check)", `UPDATE public."users" SET "groupId" = 'pGb', "updatedAt" = now() WHERE "id" = 'puA'`)] },
    { name: "users edit: deactivate a server admin (s_b)", scheduleWriter: true, steps: [...usersCheck(v, "s_b"), s("UPDATE users row (deferred row check)", `UPDATE s_b."users" SET "isActive" = false, "updatedAt" = now() WHERE "id" = 'buA'`)] },
    { name: "groups edit: drop users:edit (public)", scheduleWriter: true, steps: [...usersCheck(v, "public"), s("UPDATE groups row (deferred group check)", `UPDATE public."groups" SET "permissions" = array_remove("permissions", 'users:edit'), "updatedAt" = now() WHERE "id" = 'pGa'`)] },
    { name: "auto-backup time (public)", scheduleWriter: true, steps: [
      s("backup_settings FOR UPDATE", `SELECT 1 FROM public."backup_settings" WHERE "id" = 'default' FOR UPDATE`),
      s("scheduling_preferences FOR UPDATE", `SELECT 1 FROM public."scheduling_preferences" ORDER BY "id" LIMIT 1 FOR UPDATE`),
      s("UPDATE timeZone", `UPDATE public."scheduling_preferences" SET "timeZone" = 'UTC'`)] },
    { name: "old build: security columns (public)", scheduleWriter: true, steps: [s("UPDATE scheduling_preferences (mirror → server_settings)", `UPDATE public."scheduling_preferences" SET "requireTotp" = NOT "requireTotp"`)] },
    // Card #671: the manage-access page and the company-administrator role (src/lib/directory/company-admin.ts).
    accessChange("grant"),
    accessChange("revoke"),
    dirWriter(v, "addCompanyAdmin", { logins: ["lC", "lD"], companies: [COMPANY], ...guardIn(v),
      write: [...guardRead(v, COMPANY), s("company read", `SELECT "status" FROM yosched_dir."companies" WHERE "id" = '${COMPANY}'`),
        s("INSERT role", `INSERT INTO yosched_dir."company_admins" ("companyId","loginId","createdBy") VALUES ('${COMPANY}','lC','lC') ON CONFLICT DO NOTHING`)] }),
    dirWriter(v, "removeCompanyAdmin", { logins: ["lC", "lD"], ...guardIn(v),
      write: [...guardRead(v, COMPANY), s("DELETE role", `DELETE FROM yosched_dir."company_admins" WHERE "companyId" = '${COMPANY}' AND "loginId" = 'lD'`)] }),
    // Card #683: renaming (src/lib/directory/rename.ts) and making a company; the address triggers
    // write company_addresses / schedule_addresses inside the UPDATE or INSERT.
    ...(v !== "r5" ? [] : [
      dirWriter(v, "renameCompany", { logins: ["lC"], companies: [COMPANY], moves: "guard",
        write: [...guardRead(v, COMPANY), s("company read", `SELECT "status", "name", "slug" FROM yosched_dir."companies" WHERE "id" = '${COMPANY}'`),
          s("UPDATE company slug (trigger → company_addresses)", `UPDATE yosched_dir."companies" SET "slug" = CASE WHEN "slug" LIKE '%-x' THEN left("slug", -2) ELSE "slug" || '-x' END, "updatedAt" = now() WHERE "id" = '${COMPANY}'`)] }),
      dirWriter(v, "createCompany", { logins: ["lC"], companies: [],
        write: [s("INSERT company (trigger → company_addresses)", `INSERT INTO yosched_dir."companies" ("id","slug","name","status","updatedAt") VALUES (md5(random()::text), 'c' || md5(random()::text), 'New', 'active', now())`)] }),
      renameScheduleActor(),
      // Card #686: rebuilding from a logins backup.
      rebuildTx1Actor(),
      rebuildFlipActor(),
      rebuildDiscardActor(),
      // Card #719: delete and restore.
      deleteScheduleActor(),
      restoreScheduleActor(),
      deleteCompanyActor(),
      restoreCompanyActor(),
      // Card #719 2b: erase for good.
      eraseScheduleTx("eraseSchedule (sera)", ERASE_ONE, COMPANY),
      eraseScheduleTx("eraseCompany, a schedule's tx (secb of ceca)", ERASE_CO_ONE, ERASE_CA),
      eraseCompanyFinalActor(),
      dirWriteFreshActor(),
      deleteScheduleFreshActor(),
      // Card #613 3a: freezing a company for its move, and the guarded new-schedule flip.
      freezeActor(v),
      unfreezeActor(v),
      newScheduleFlipActor(),
    ]),
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runTx(c: Client, steps: Step[], from: number, to: number, begin: boolean, commit: boolean): Promise<{ code: string; at: string; message: string } | null> {
  let i = from;
  try {
    if (begin) await c.query("BEGIN");
    for (; i < to; i++) await c.query(steps[i].sql, steps[i].params ?? []);
    if (commit) { i = steps.length; await c.query("COMMIT"); }
    return null;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    const err = e as { code?: string; message?: string };
    return { code: err.code ?? "?", at: i < steps.length ? steps[i].label : "COMMIT (deferred checks)", message: err.message ?? String(e) };
  }
}

/** A to k, then B, then the rest of A. */
async function runPair(A: Actor, B: Actor, k: number, lane: Lane = lanes[0]): Promise<Finding[]> {
  const { admin, a: ca, b: cb } = lane;
  await admin.query(resetSql());
  const out: Finding[] = [];
  const first = await runTx(ca, A.steps, 0, k, true, false);
  if (first) return [{ a: A.name, k, at: first.at, b: B.name, code: first.code, who: "A", message: first.message }];
  let bDone = false;
  const bRun = runTx(cb, B.steps, 0, B.steps.length, true, true).then((r) => { bDone = true; return r; });
  for (let t = 0; t < 400 && !bDone; t++) {
    const { rows } = await admin.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [lane.bPid]);
    if (rows[0]?.wait_event_type === "Lock") break;
    await sleep(2);
  }
  const rest = await runTx(ca, A.steps, k, A.steps.length, false, true);
  const bRes = await bRun;
  if (rest) out.push({ a: A.name, k, at: rest.at, b: B.name, code: rest.code, who: "A", message: rest.message });
  if (bRes) out.push({ a: A.name, k, at: bRes.at, b: B.name, code: bRes.code, who: "B", message: bRes.message });
  return out;
}

type Run = { A: Actor; B: Actor; k: number };
/** Every pause point of A, its end included. */
const everyPause = (A: Actor, B: Actor): Run[] => Array.from({ length: A.steps.length + 1 }, (_, k) => ({ A, B, k }));
/** Runs them all, each lane taking the next one; the findings per run, in the order given. */
async function runAll(runs: Run[]): Promise<Finding[][]> {
  const found: Finding[][] = new Array(runs.length);
  let next = 0;
  await Promise.all(lanes.map(async (lane) => {
    while (next < runs.length) {
      const i = next++;
      found[i] = await runPair(runs[i].A, runs[i].B, runs[i].k, lane);
    }
  }));
  return found;
}

/** Pairs the database order alone can't make safe, which the restore fence (layer 1) keeps apart:
 *  two restores, and a restore against a gated schedule write. A schedule write's deferred check
 *  reads EVERY schedule's users and groups at commit, after its own row locks, so it meets a
 *  restore of any schedule in the opposite order; only the gates order them. */
const fenced = (a: Actor, b: Actor) => (a.restore && b.restore) || (a.restore && !!b.scheduleWriter) || (b.restore && !!a.scheduleWriter);

async function sweep(v: Variant, only?: (a: Actor, b: Actor) => boolean): Promise<{ runs: number; findings: Finding[]; fencedRuns: number; fencedFindings: Finding[] }> {
  const list = actors(v);
  const findings: Finding[] = [], fencedFindings: Finding[] = [];
  let runs = 0, fencedRuns = 0;
  const all: Run[] = [];
  for (const A of list) {
    for (const B of list) {
      if (A.restore && B.restore) continue; // never run: the fence runs one restore at a time, server-wide
      if (only && !only(A, B)) continue;
      all.push(...everyPause(A, B));
    }
  }
  (await runAll(all)).forEach((r, i) => {
    if (fenced(all[i].A, all[i].B)) { fencedRuns++; fencedFindings.push(...r); } else { runs++; findings.push(...r); }
  });
  return { runs, findings, fencedRuns, fencedFindings };
}

/** Card #719 2b: the same erase twice. The second finds the target erased already and changes no row
 *  (22012 from once()): the real code answers 410 there, and the schedule gates keep the two apart anyway. */
const secondErase = (f: Finding) => f.code === "22012" && f.a === f.b && f.a.startsWith("erase") && f.who === (f.k === 0 ? "A" : "B");
const describeFinding = (f: Finding) => `${f.code} ${f.a} paused after step ${f.k} × ${f.b}: ${f.who} failed at "${f.at}"`;
const pairIs = (f: Finding, x: string, y: string) => (f.a.startsWith(x) && f.b.startsWith(y)) || (f.a.startsWith(y) && f.b.startsWith(x));

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  await pg.admin.query(`INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES ($1,'cmain0000000000000000000','b','B','s_b','ready',now())`, [SCHEDULES[0].id]);
  // Card #686: the rebuilt schedules the flip and discard actors work on.
  await pg.admin.query(`INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES
    ($1,'cmain0000000000000000000','rf','RF',$3,'rebuilding',now()), ($2,'cmain0000000000000000000','rd','RD',$4,'rebuilding',now())`,
    [REBUILD_FLIP, REBUILD_DISCARD, `s_${REBUILD_FLIP}`, `s_${REBUILD_DISCARD}`]);
  // Card #719: the company the delete and restore actors work on, with one ready schedule (no storage area).
  await pg.admin.query(`INSERT INTO yosched_dir."companies" ("id","slug","name","status","updatedAt") VALUES ($1,'del','Del','active',now())`, [DEL_COMPANY]);
  await pg.admin.query(`INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES ($1,$2,'d','D',$3,'ready',now())`,
    [DEL_SCHEDULE, DEL_COMPANY, `s_${DEL_SCHEDULE}`]);
  // Card #719 2b: the erase targets (resetSql gives them their state and storage areas).
  await pg.admin.query(`INSERT INTO yosched_dir."companies" ("id","slug","name","status","updatedAt") VALUES ($1,'eca','ECA','active',now()), ($2,'eco','ECO','active',now())`, [ERASE_CA, ERASE_CO]);
  await pg.admin.query(`INSERT INTO yosched_dir."schedules" ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES
    ($1,'cmain0000000000000000000','era','ERA',$2,'ready',now()), ($3,$4,'ecb','ECB',$5,'ready',now()), ($6,$7,'eco','ECO',$8,'ready',now())`,
    [ERASE_ONE, `s_${ERASE_ONE}`, ERASE_CO_ONE, ERASE_CA, `s_${ERASE_CO_ONE}`, ERASE_CO_DONE, ERASE_CO, `s_${ERASE_CO_DONE}`]);
  // The real migrations: the directory's server_settings; card #753 slice B retired both of its mirrors
  // (the directory's and the first schedule's), so neither trigger may be left.
  const { rows } = await pg.admin.query(`SELECT to_regclass('yosched_dir.server_settings') AS t,
    (SELECT count(DISTINCT tgname)::int FROM pg_trigger WHERE tgname IN ('server_settings_mirror', 'prefs_mirror_to_server_settings', 'logins_mirror_to_users', 'users_mirror_to_login')) AS n`);
  if (!rows[0].t || rows[0].n !== 0) throw new Error("the server_settings migration is missing, or a retired mirror is still there");
  for (const sc of SCHEDULES) {
    await pg.admin.query(`SET search_path = ${sc.schema}`);
    const db: Db = {
      query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rowCount ?? 0,
    };
    topo[sc.schema] = topoOrder(await readCatalog(db));
  }
  await pg.admin.query(`SET search_path = public`);
  const recorded: Step[] = [];
  await lockForDirectoryReplace({
    query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
    exec: async (sql: string) => { recorded.push(s(sql.replace(/^LOCK TABLE /, "").replace(/ MODE$/, ""), sql)); return 0; },
  }, SCHEDULES.map((sc) => ({ id: sc.id, schemaName: sc.schema })));
  realReplaceLocks = recorded;
  const meta: Step[] = [];
  const recorder: Db = {
    query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
    exec: async (sql: string) => { meta.push(s(sql.replace(/^LOCK TABLE /, "").replace(/ MODE$/, ""), sql)); return 0; },
  };
  await lockDirectoryMeta(recorder);
  await lockAddresses(recorder);
  realFirstRunMetaLocks = meta;
  const urls = [pg.url, ...await pg.copies(LANES - 1)];
  for (const [i, connectionString] of urls.entries()) {
    const open = async () => {
      const c = new Client({ connectionString });
      await c.connect();
      conns.push(c);
      return c;
    };
    const a = await open(), b = await open();
    for (const c of [a, b]) await c.query(`SET deadlock_timeout = '20ms'; SET lock_timeout = '4s'; SET statement_timeout = '10s'`);
    lanes.push({ admin: i === 0 ? pg.admin : await open(), a, b, bPid: (await b.query(`SELECT pg_backend_pid() AS p`)).rows[0].p });
  }
  bPid = lanes[0].bPid;
}, 180_000);

afterAll(async () => {
  for (const c of conns) await c.end().catch(() => {});
  await pg?.stop();
}, 60_000);

describe("card #612 S3a: lock order, every pair at every pause point", () => {
  it("the model is sound: every actor runs alone without an error", async () => {
    for (const v of ["r3", "r4", "r5"] as const) {
      for (const A of actors(v)) {
        await pg.admin.query(resetSql());
        const r = await runTx(conns[0], A.steps, 0, A.steps.length, true, true);
        expect(r, `${v} ${A.name}: ${r?.message}`).toBeNull();
      }
    }
    // The first schedule's restore takes its tables one at a time, scheduling_preferences before users.
    expect(topo.public.indexOf("scheduling_preferences")).toBeLessThan(topo.public.indexOf("users"));
  }, 60_000);

  // The harness can find a deadlock (a sweep that finds nothing proves something only if it could): two
  // transactions taking a schedule table and the logins table in opposite orders.
  it("the harness detects a deadlock between two opposite lock orders", async () => {
    const lock = (t: string) => s(`EXCLUSIVE ${t}`, `LOCK TABLE ${t} IN EXCLUSIVE MODE`);
    const A: Actor = { name: "users then logins", steps: [lock(`public."users"`), lock(`yosched_dir."logins"`)] };
    const B: Actor = { name: "logins then users", steps: [lock(`yosched_dir."logins"`), lock(`public."users"`)] };
    const findings = await runPair(A, B, 1);
    expect(findings.some((f) => f.code === "40P01"), JSON.stringify(findings)).toBe(true);
  }, 60_000);

  // r3 (#4010) and r4 (#4023) deadlocked through the card-612 mirror (directory -> the first schedule's
  // prefs) and the schedule-side server-admin check. Card #753 slice B retired both: the old orders no
  // longer deadlock.
  it("card #753: r3's and r4's old orders no longer deadlock", async () => {
    const r3 = await sweep("r3", (a, b) => [a.name, b.name].includes("restore public") && [a.name, b.name].includes("saveServerSecurity"));
    const r4 = await sweep("r4", (a, b) => [a.name, b.name].some((n) => n.startsWith("users edit: a server admin's group")) && [a.name, b.name].includes("recordFailedAttempt"));
    expect(r3.runs + r3.fencedRuns).toBeGreaterThan(0);
    expect(r4.runs + r4.fencedRuns).toBeGreaterThan(0);
    expect([...r3.findings, ...r4.findings].filter((f) => f.code === "40P01").map(describeFinding)).toEqual([]);
  }, 240_000);

  // What makes the removal wait is the grant's users table lock: the removal's dirWrite takes users ROW
  // EXCLUSIVE before anything else. (The role row FOR SHARE is not enough alone: a removal that got past
  // the users lock would hold the target login FOR UPDATE and the grant's FOR KEY SHARE on it would deadlock.)
  it("card #671: a grant holding its company-role lock, then a role removal: the removal waits on the users lock, then both commit", async () => {
    const list = actors("r5");
    const grant = list.find((a) => a.name.startsWith("access grant"))!;
    const removal = list.find((a) => a.name === "removeCompanyAdmin")!;
    const held = grant.steps.findIndex((x) => x.label === "company role FOR SHARE") + 1;
    expect(held).toBeGreaterThan(0);
    await pg.admin.query(resetSql());
    const [ca, cb] = conns;
    expect(await runTx(ca, grant.steps, 0, held, true, false)).toBeNull();
    let bDone = false;
    const bRun = runTx(cb, removal.steps, 0, removal.steps.length, true, true).then((r) => { bDone = true; return r; });
    let waited = false;
    for (let t = 0; t < 400 && !bDone && !waited; t++) {
      const { rows } = await pg.admin.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [bPid]);
      waited = rows[0]?.wait_event_type === "Lock";
      if (!waited) await sleep(2);
    }
    expect(waited).toBe(true); // the removal can't take the role away under a grant that is using it
    expect(bDone).toBe(false);
    const { rows: waits } = await pg.admin.query(`SELECT l."locktype", l."relation"::regclass::text AS rel FROM pg_locks l WHERE l."pid" = $1 AND NOT l."granted"`, [bPid]);
    expect(waits).toEqual([{ locktype: "relation", rel: "s_b.users" }]);
    expect(await runTx(ca, grant.steps, held, grant.steps.length, false, true)).toBeNull();
    expect(await bRun).toBeNull();
    // The grant was made while lD still held the role; the removal then went through.
    expect((await pg.admin.query(`SELECT "isActive" FROM s_b."users" WHERE "id" = 'buD'`)).rows).toEqual([{ isActive: true }]);
    expect((await pg.admin.query(`SELECT 1 FROM yosched_dir."company_admins" WHERE "companyId" = '${COMPANY}' AND "loginId" = 'lD'`)).rowCount).toBe(0); // card #719 2b: lD also administers ceco
  }, 60_000);

  it("card #719 2b: erase against every writer, at every pause point of either: no finding outside the fence", async () => {
    const started = Date.now();
    const erase = (x: Actor) => x.name.startsWith("erase") || x.name.includes("fresh ready list");
    const { runs, findings, fencedRuns, fencedFindings } = await sweep("r5", (a, b) => erase(a) || erase(b));
    const classes = [...new Set(fencedFindings.map((f) => `${f.code} ${f.a} × ${f.b}`))];
    console.log(`card #719 2b: ${runs} runs in ${Math.round((Date.now() - started) / 1000)} s, ${findings.length} findings (${findings.filter(secondErase).length} the same erase twice)\n${findings.filter((f) => !secondErase(f)).map(describeFinding).join("\n")}`
      + `\nfenced only: ${fencedRuns} runs, ${fencedFindings.length} findings in ${classes.length} pairs\n${classes.join("\n")}`);
    expect(runs).toBeGreaterThan(1000);
    // Each erase run twice over itself finds nothing left the second time, once per pause point (0 to its last step).
    // Card #613 3a added the move guard (2 steps) to each, so this is 3 actors × (12 steps + 1) = 39.
    const eraseActors = actors("r5").filter((x) => x.name.startsWith("erase"));
    expect(eraseActors.length).toBe(3);
    expect(findings.filter(secondErase).length).toBe(eraseActors.reduce((n, x) => n + x.steps.length + 1, 0));
    expect(findings.filter((f) => !secondErase(f)).map(describeFinding)).toEqual([]);
  }, 600_000);

  it("r5's order: no deadlock, timeout or error for any ordered pair at any pause point", async () => {
    const started = Date.now();
    const { runs, findings, fencedRuns, fencedFindings } = await sweep("r5");
    const classes = [...new Set(fencedFindings.map((f) => `${f.code} ${f.a} × ${f.b}`))];
    console.log(`r5: ${runs} runs in ${Math.round((Date.now() - started) / 1000)} s, ${findings.length} findings\n${findings.map(describeFinding).join("\n")}`
      + `\nfenced only (restore × gated schedule write; layer 1 keeps them apart): ${fencedRuns} runs, ${fencedFindings.length} findings in ${classes.length} pairs\n${classes.join("\n")}`);
    // Every finding the database order leaves is one the fence covers: a restore and a schedule write.
    expect(fencedFindings.every((f) => fenced(actors("r5").find((x) => x.name === f.a)!, actors("r5").find((x) => x.name === f.b)!))).toBe(true);
    expect(findings.filter((f) => !secondErase(f)).map(describeFinding)).toEqual([]);
  }, 900_000);
});

describe("card #753 slice C (card #760): the ready flip and a directory migration lock in one order", () => {
  async function pairs(A: Actor, Bs: Actor[]): Promise<{ runs: number; findings: Finding[] }> {
    const all = Bs.flatMap((B) => [...everyPause(A, B), ...everyPause(B, A)]);
    return { runs: all.length, findings: (await runAll(all)).flat() };
  }
  it("the harness finds the 0.688.0 deadlock: the old flip against the migration", async () => {
    const { findings } = await pairs(dirMigrationActor(), [oldFlipActor()]);
    expect(findings.some((f) => f.code === "40P01"), JSON.stringify(findings)).toBe(true);
  }, 240_000);
  it("the migration against the ready flip, rebuild Tx1 and a company import's final transaction, both start orders, every pause point: no finding", async () => {
    const list = actors("r5");
    const flip = list.find((a) => a.name === "rebuild flip")!;
    const tx1 = list.find((a) => a.name === "rebuild Tx1")!;
    expect(flip.steps[0].sql).toBe(FIRST_RUN_LOCK_SQL);
    expect(tx1.steps[0].sql).toBe(FIRST_RUN_LOCK_SQL);
    const { runs, findings } = await pairs(dirMigrationActor(), [flip, tx1, companyImportFinalActor()]);
    expect(runs).toBeGreaterThan(50);
    expect(findings.map(describeFinding)).toEqual([]);
  }, 600_000);
  it("the first-run restore against the flip and a company import: they take turns on the first-run lock, no finding", async () => {
    const list = actors("r5");
    const { runs, findings } = await pairs(initialRestoreActor(), [list.find((a) => a.name === "rebuild flip")!, companyImportFinalActor()]);
    expect(runs).toBeGreaterThan(20);
    expect(findings.map(describeFinding)).toEqual([]);
  }, 600_000);
});

/** Card #753 slice D2: a company restore's directory transaction (company-restore.ts), on the main company: its
 *  rows locked as a company delete locks them, the restorer rechecked, the name, an undelete, one company-only
 *  login written and one re-added (its id fixed before), the shared-login reads, the administrators, then the
 *  server-admins check last. */
function companyRestoreDirActor(): Actor {
  const arr = (...ids: string[]) => `{${ids.join(",")}}`;
  return { name: "company restore directory tx (cmain)", steps: [
    s("ROW EXCLUSIVE yosched_dir.schedules", COMPANY_RESTORE_SQL.lockSchedules),
    s("ROW EXCLUSIVE yosched_dir.companies", COMPANY_RESTORE_SQL.lockCompanies),
    s("company row FOR UPDATE", fill(COMPANY_RESTORE_SQL.companyForUpdate, COMPANY)),
    s("its schedule rows FOR UPDATE", fill(COMPANY_RESTORE_SQL.schedulesForUpdate, COMPANY)),
    ...deleteRecheck("lC"),
    s("may manage the company FOR KEY SHARE", fill(COMPANY_RESTORE_SQL.mayManage, "lC", COMPANY)),
    s("UPDATE company name", fill(COMPANY_RESTORE_SQL.renameCompany, COMPANY, "Restored")),
    s("UPDATE undelete", fill(COMPANY_RESTORE_SQL.undelete, arr(SCHEDULES[0].id))),
    s("logins FOR UPDATE", fill(COMPANY_RESTORE_SQL.loginsForUpdate, arr("lD"))),
    s("shared: server admins", `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY('{lD}'::text[]) AND "isServerAdmin" ORDER BY "id"`),
    s("shared: other companies' admins", `SELECT DISTINCT "loginId" AS id FROM yosched_dir."company_admins" WHERE "loginId" = ANY('{lD}'::text[]) AND "companyId" <> '${COMPANY}' ORDER BY 1`),
    s("shared: other companies' schedules", `SELECT s."schemaName" FROM yosched_dir."schedules" s WHERE s."status" IN ('ready', 'archived') AND s."companyId" <> '${COMPANY}'
      AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL ORDER BY s."id"`),
    s("UPDATE login", fill(COMPANY_RESTORE_SQL.updateLogin, "lD", "lD", "h3", "", "false", "false", "9").replace(`"totpSecret" = ''`, `"totpSecret" = NULL`)),
    s("INSERT re-added login", fill(COMPANY_RESTORE_SQL.insertLogin, "lR", "user-7@example.com", "lR", "h1", "", "false", "false", "1").replace(`'h1', '',`, `'h1', NULL,`)),
    s("administrators' logins FOR KEY SHARE", fill(COMPANY_RESTORE_SQL.adminLogins, arr("lD", "lR"))),
    s("DELETE other administrators", fill(COMPANY_RESTORE_SQL.deleteAdminsExcept, COMPANY, arr("lD", "lR"))),
    s("INSERT administrator", fill(COMPANY_RESTORE_SQL.insertAdmin, COMPANY, "lR", "lC")),
    ...deleteAssert,
  ] };
}

describe("card #753 slice D2: a company restore's directory transaction and erase", () => {
  it("against every erase transaction, both start orders, every pause point: no deadlock, timeout or error", async () => {
    const restore = companyRestoreDirActor();
    for (const st of restore.steps) expect(st.sql).not.toMatch(/\$\d/); // every parameter filled
    const erases = actors("r5").filter((a) => a.name.startsWith("erase"));
    expect(erases.length).toBeGreaterThanOrEqual(3);
    const all = erases.flatMap((B) => [...everyPause(restore, B), ...everyPause(B, restore)]);
    const findings = (await runAll(all)).flat();
    expect(all.length).toBeGreaterThan(60);
    expect(findings.map(describeFinding)).toEqual([]);
  }, 600_000);
});

/** Card #613 slice 2: the other servers' list. Its writers run in dirWrite (actor login, epoch), then lock the list
 *  (an add SHARE ROW EXCLUSIVE, so two adds count one after the other; an edit or a remove ROW EXCLUSIVE). Both
 *  logins restores take the list EXCLUSIVE last, after the logins and the company backup tables. */
function otherServerWriter(kind: "add" | "edit"): Actor {
  return dirWriter("r5", `${kind}OtherServer`, { logins: ["lC"], write: kind === "add"
    ? [s("SHARE ROW EXCLUSIVE other_servers", OTHER_SERVERS_ADD_LOCK_SQL),
      s("count", `SELECT count(*) FROM yosched_dir."other_servers"`),
      s("INSERT", `INSERT INTO yosched_dir."other_servers" ("id", "name", "address", "updatedAt") VALUES (md5(random()::text), 'X', 'https://' || md5(random()::text) || '.example.com', now())`)]
    : [s("ROW EXCLUSIVE other_servers", OTHER_SERVERS_WRITE_LOCK_SQL),
      s("UPDATE", `UPDATE yosched_dir."other_servers" SET "name" = 'Y', "updatedAt" = now() WHERE "id" = 'os-harness'`)] });
}
const listRestoreSteps = (): Step[] => [
  s("EXCLUSIVE company_backup_keys", `LOCK TABLE yosched_dir."company_backup_keys" IN EXCLUSIVE MODE`),
  s("EXCLUSIVE company_backup_settings", `LOCK TABLE yosched_dir."company_backup_settings" IN EXCLUSIVE MODE`),
  s("EXCLUSIVE other_servers", OTHER_SERVERS_RESTORE_LOCK_SQL),
  s("replace the list", `CREATE TEMP TABLE os_snap ON COMMIT DROP AS SELECT * FROM yosched_dir."other_servers"; DELETE FROM yosched_dir."other_servers";
    INSERT INTO yosched_dir."other_servers" SELECT * FROM os_snap`),
  // Card #613 3a: then the companies being moved (format 11), last.
  s("EXCLUSIVE company_moves", COMPANY_MOVES_RESTORE_LOCK_SQL),
  s("replace the moves", `CREATE TEMP TABLE cm_snap ON COMMIT DROP AS SELECT * FROM yosched_dir."company_moves"; DELETE FROM yosched_dir."company_moves";
    INSERT INTO yosched_dir."company_moves" SELECT * FROM cm_snap`),
];
function replaceDirectoryWithList(): Actor {
  const base = replaceDirectory("r5");
  const at = base.steps.findIndex((x) => x.label === "rotate the epoch");
  return { ...base, name: "replaceDirectory (with the other servers)", steps: [...base.steps.slice(0, at), ...listRestoreSteps(), ...base.steps.slice(at)] };
}
function firstRunDirectoryWithList(): Actor {
  return { name: "first-run logins restore (with the other servers)", restore: true, steps: [
    ...realFirstRunMetaLocks, // card #613 3a: the real restore's first locks (slice 2's model left them out)
    s("ACCESS EXCLUSIVE logins", `LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`),
    s("count logins", `SELECT count(*) FROM yosched_dir."logins"`),
    ...listRestoreSteps(),
  ] };
}

describe("card #613 slice 2: the other servers' writes and the logins restores", () => {
  it("an add and an edit against both logins restores and against each other, both start orders, every pause point: no finding", async () => {
    for (const { admin } of lanes) await admin.query(`INSERT INTO yosched_dir."other_servers" ("id", "name", "address", "updatedAt") VALUES ('os-harness', 'H', 'https://harness.example.com', now()) ON CONFLICT DO NOTHING`);
    const add = otherServerWriter("add"), edit = otherServerWriter("edit");
    const all: Run[] = [];
    for (const [A, B] of [[add, replaceDirectoryWithList()], [edit, replaceDirectoryWithList()], [add, firstRunDirectoryWithList()], [edit, firstRunDirectoryWithList()], [add, add], [add, edit]] as const) all.push(...everyPause(A, B), ...everyPause(B, A));
    const findings = (await runAll(all)).flat();
    expect(all.length).toBeGreaterThan(100);
    expect(findings.map(describeFinding)).toEqual([]);
  }, 600_000);
});

describe("card #613 slice 3a: freezing a company for its move", () => {
  it("the real directory restore code takes the moves lock last, after the other servers' list", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    for (const f of ["src/lib/backup/directory-restore.ts", "src/lib/backup/directory.ts"]) {
      const src = readFileSync(path.resolve(__dirname, "../../..", f), "utf8");
      const os = src.lastIndexOf("restoreOtherServersPart(");
      const cm = src.lastIndexOf("restoreCompanyMovesPart(");
      expect(os, f).toBeGreaterThan(0);
      expect(cm, f).toBeGreaterThan(os);
    }
  });

  it("a frozen company's guard read sees the move; the change lock waits for a guarded write in flight, and a guarded write waits for a freeze", async () => {
    const { COMPANY_MOVES_CHANGE_LOCK_SQL } = await import("@/lib/directory/company-moves");
    await pg.admin.query(resetSql());
    const [ca, cb] = conns;
    try {
      await ca.query("BEGIN"); await ca.query(COMPANY_MOVES_GUARD_LOCK_SQL);
      await cb.query("BEGIN"); await cb.query("SET LOCAL lock_timeout = '300ms'");
      await expect(cb.query(COMPANY_MOVES_CHANGE_LOCK_SQL)).rejects.toMatchObject({ code: "55P03" });
      await cb.query("ROLLBACK"); await ca.query("ROLLBACK");
      // Two guarded writes never wait on each other.
      await ca.query("BEGIN"); await ca.query(COMPANY_MOVES_GUARD_LOCK_SQL);
      await cb.query("BEGIN"); await cb.query("SET LOCAL lock_timeout = '300ms'");
      await expect(cb.query(COMPANY_MOVES_GUARD_LOCK_SQL)).resolves.toBeDefined();
      await cb.query("ROLLBACK"); await ca.query("ROLLBACK");
      // A freeze in flight holds every guarded write back until it commits; then the write sees the row.
      await ca.query("BEGIN"); await ca.query(COMPANY_MOVES_CHANGE_LOCK_SQL);
      await ca.query(`INSERT INTO yosched_dir."company_moves" ("companyId", "toName", "toAddress", "updatedAt") VALUES ('${COMPANY}', 'H', 'https://harness.example.com', now())`);
      await cb.query("BEGIN");
      const guarded = cb.query(COMPANY_MOVES_GUARD_LOCK_SQL).then(() => cb.query(fill(MOVE_OF_COMPANY_SQL, COMPANY)));
      await sleep(50);
      await ca.query("COMMIT");
      expect((await guarded).rows).toEqual([{ toName: "H", toAddress: "https://harness.example.com" }]);
      await cb.query("ROLLBACK");
    } finally {
      await cb.query("ROLLBACK").catch(() => {}); await ca.query("ROLLBACK").catch(() => {});
      await pg.admin.query(`DELETE FROM yosched_dir."company_moves"`);
    }
  }, 60_000);

  it("freeze and unfreeze against every writer and both logins restores, both start orders, every pause point: no finding outside the fence", async () => {
    for (const { admin } of lanes) await admin.query(`INSERT INTO yosched_dir."other_servers" ("id", "name", "address", "updatedAt") VALUES ('os-harness', 'H', 'https://harness.example.com', now()) ON CONFLICT DO NOTHING`);
    expect(realFirstRunMetaLocks.map((x) => x.label)).toEqual(expect.arrayContaining(['yosched_dir."schedules" IN EXCLUSIVE', 'yosched_dir."companies" IN EXCLUSIVE']));
    const started = Date.now();
    const moving = (x: Actor) => x.name === "freezeCompany" || x.name === "unfreezeCompany" || x.name === "new schedule flip";
    const { runs, findings, fencedRuns, fencedFindings } = await sweep("r5", (a, b) => moving(a) || moving(b));
    const more: Run[] = [];
    for (const A of [freezeActor("r5"), unfreezeActor("r5")]) {
      for (const B of [replaceDirectoryWithList(), firstRunDirectoryWithList()]) more.push(...everyPause(A, B), ...everyPause(B, A));
    }
    const extra = (await runAll(more)).flat();
    console.log(`card #613 3a: ${runs + more.length} runs in ${Math.round((Date.now() - started) / 1000)} s; fenced only: ${fencedRuns} runs, ${fencedFindings.length} findings`);
    expect(runs).toBeGreaterThan(500);
    expect([...findings.filter((f) => !secondErase(f)), ...extra].map(describeFinding)).toEqual([]);
  }, 900_000);
});
