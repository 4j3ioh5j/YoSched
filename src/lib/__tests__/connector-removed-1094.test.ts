import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1094 (owner, 2026-12-21): the spreadsheet connector is removed. Import and Export stay exactly as they were.
// On a REAL Postgres (a private embedded server; never the live one): the data migration, then Import's stamp
// confirming an export a spreadsheet had already read (it is kept). Then the 410 answer an installed macro gets, a
// Settings tab from before the removal still saving, and no connector code or UI left behind.

const ROOT = join(__dirname, "../../..");
const MIGRATION = "20270108000000_retire_connector_1094";
const migrationSql = readFileSync(join(ROOT, "prisma/migrations", MIGRATION, "migration.sql"), "utf8");
// Card #1095 dropped the tables and columns this migration works on; its rollback SQL gives them back.
const oldShapeSql = readFileSync(join(ROOT, "prisma/rollback/20270109000000_restore_connector_1095.sql"), "utf8");
const DROP = "20270109000000_drop_connector_1095";
const dropSql = readFileSync(join(ROOT, "prisma/migrations", DROP, "migration.sql"), "utf8");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

let pg: TestPg;
let SA: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const count = async (sql: string) => Number((await q(sql)).rows[0].n);
const migrate = async (schema: string) => { await q(`SET search_path = ${schema}`); try { await q(migrationSql); } finally { await q(`SET search_path = public`); } };

describe("card #1094: the connector data migration (real Postgres)", () => {
  beforeAll(async () => {
    pg = await startTestPg(["public", "s_bare"]);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") SELECT 'bare', "companyId", 'bare', 'Bare', 's_bare', 'ready', now() FROM yosched_dir.schedules WHERE "schemaName" = 'public'`);
    await q(oldShapeSql);
    SA = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
    (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES ('L1', 'user-1@example.com', 'Person One', 0, 'x', now())`);
    for (const s of ["public", "s_bare"]) {
      await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gsch', 'Scheduler', ARRAY['schedule:edit'], now())`);
      await q(`INSERT INTO ${s}.merge_settings (id, "connectorEnabled", "updatedAt") VALUES ('default', true, now())`);
    }
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u1', 'Person One', 'gsch', 'L1', now())`);
    await q(`INSERT INTO public.employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
    await q(`INSERT INTO public.staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now())`);
    await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
    // Four exports of the file: a Get no spreadsheet read (goes), a Get a spreadsheet read (stays, for its stamp),
    // a confirmed Get never read (stays: it is a saved record), and an ordinary Export (untouched).
    await q(`INSERT INTO public.merge_exports (id, "fileId", "rangeStart", "rangeEnd", layout, "fileName", "confirmMode", "confirmedAt") VALUES
      ('e_unread', 'mf', '2027-01-04', '2027-01-05', 'original', 'Rota.xlsx', 'stamp', NULL),
      ('e_read', 'mf', '2027-01-04', '2027-01-05', 'original', 'Rota.xlsx', 'stamp', NULL),
      ('e_conf', 'mf', '2027-01-04', '2027-01-05', 'original', 'Rota.xlsx', 'stamp', now()),
      ('e_plain', 'mf', '2027-01-04', '2027-01-05', 'original', 'Rota.xlsx', 'stamp', NULL)`);
    for (const e of ["e_unread", "e_read", "e_conf", "e_plain"]) {
      await q(`INSERT INTO public.merge_export_cells (id, "exportId", "staffId", date, value) VALUES ($1, $2, 's1', '2027-01-04', 'D')`, [`c_${e}`, e]);
    }
    await q(`INSERT INTO public.connector_keys (id, "userId", "loginId", name, "secretHash", sv, "epochHash", "expiresAt", scope) VALUES
      ('k1', 'u1', 'L1', 'Office PC', repeat('a', 64), 0, repeat('b', 16), now() + interval '7 days', 'send-get')`);
    await q(`INSERT INTO public.connector_files ("userId", "keyId", "fileName", bytes, size, sha256, "sentAt") VALUES ('u1', 'k1', 'Rota.xlsx', '\\x00'::bytea, 1, repeat('c', 64), now())`);
    // connector_writes holds one row per person; the read and the confirmed ones are a second and third person's.
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES ('L2', 'user-2@example.com', 'Person Two', 0, 'x', now()), ('L3', 'user-3@example.com', 'Person Three', 0, 'x', now())`);
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u2', 'Person Two', 'gsch', 'L2', now()), ('u3', 'Person Three', 'gsch', 'L3', now())`);
    await q(`INSERT INTO public.connector_writes ("userId", "loginId", "exportId", "sentSha256", "fileName", stamp, rows, cells, "preparedAt", "expiresAt", "readAt") VALUES
      ('u1', 'L1', 'e_unread', repeat('c', 64), 'Rota.xlsx', 's', '[]', 1, now(), now() + interval '1 hour', NULL),
      ('u2', 'L2', 'e_read', repeat('c', 64), 'Rota.xlsx', 's', '[]', 1, now(), now() + interval '1 hour', now()),
      ('u3', 'L3', 'e_conf', repeat('c', 64), 'Rota.xlsx', 's', '[]', 1, now(), now() + interval '1 hour', NULL)`);
    await q(`INSERT INTO public.connector_audit (id, "keyId", "keyName", "userId", "loginId", "userName", kind, outcome) VALUES ('a1', 'k1', 'Office PC', 'u1', 'L1', 'Person One', 'get', 'ok')`);
    // A schema without the connector tables (one never given them): the migration still runs.
    for (const t of ["connector_audit", "connector_writes", "connector_files", "connector_keys"]) await q(`DROP TABLE s_bare.${t}`);
  }, 240_000);

  afterAll(async () => {
    const { closeDirPrisma } = await import("@/lib/directory/client");
    await closeDirPrisma();
    const { disconnectAll } = await import("@/lib/prisma");
    await disconnectAll();
    await pg?.stop();
  }, 180_000);

  it("empties every connector table, deletes only the unread Get, turns the setting off; a second run changes nothing", async () => {
    await migrate("public");
    for (const t of ["connector_audit", "connector_writes", "connector_files", "connector_keys"]) expect(await count(`SELECT count(*) AS n FROM public.${t}`), t).toBe(0);
    const left = (await q(`SELECT id FROM public.merge_exports ORDER BY id`)).rows.map((r) => r.id);
    expect(left).toEqual(["e_conf", "e_plain", "e_read"]);
    expect((await q(`SELECT "exportId" FROM public.merge_export_cells ORDER BY "exportId"`)).rows.map((r) => r.exportId)).toEqual(["e_conf", "e_plain", "e_read"]);
    expect((await q(`SELECT "connectorEnabled" FROM public.merge_settings`)).rows[0].connectorEnabled).toBe(false);
    expect((await q(`SELECT "confirmedAt" FROM public.merge_exports WHERE id = 'e_conf'`)).rows[0].confirmedAt).not.toBeNull();
    await migrate("public");
    expect((await q(`SELECT id FROM public.merge_exports ORDER BY id`)).rows.map((r) => r.id)).toEqual(["e_conf", "e_plain", "e_read"]);
  });

  it("runs on a schema without the connector tables", async () => {
    await migrate("s_bare");
    expect((await q(`SELECT "connectorEnabled" FROM s_bare.merge_settings`)).rows[0].connectorEnabled).toBe(false);
  });

  it("Import's stamp still confirms an export a spreadsheet had read (it was kept)", async () => {
    // The rest of an upgrade from before this card: card #1095's drop. Without its ledger row the app refuses the schedule.
    await pg.inSchema("public", dropSql);
    await q(`INSERT INTO public._prisma_migrations (id, checksum, finished_at, migration_name) VALUES ('m1095', 'x', now(), $1)`, [DROP]);
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { settleStamp } = await import("@/lib/merge-stamp");
    const { writeGate } = await import("@/lib/write-gate");
    const fake = { ok: true, kind: "xlsx", stamp: { exportId: "e_read" } } as unknown as Parameters<typeof settleStamp>[0];
    const out = await runInScheduleId(SA, () => writeGate.shared(() => settleStamp(fake, "mf", { id: "u2", name: "Person Two" })));
    expect(out?.state).toBe("confirmed");
    expect((await q(`SELECT "confirmedAt" FROM public.merge_exports WHERE id = 'e_read'`)).rows[0].confirmedAt).not.toBeNull();
  });
});

describe("card #1094: a macro still installed gets a plain 410", () => {
  it("every method on every connector path answers 410 with the message, reading no session or key", async () => {
    const { connectorGone, CONNECTOR_GONE } = await import("@/lib/connector-gone");
    const res = await connectorGone();
    expect(res.status).toBe(410);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: CONNECTOR_GONE });
    expect(CONNECTOR_GONE).toMatch(/removed from YoSched\. Use Import and Export/);
    expect(read("src/lib/connector-gone.ts")).not.toMatch(/^import .*(prisma|auth|session)/m);
    // The route: each method is the same answer, inside the write gate every route holds (card #314).
    const route = read("src/app/api/connector/[[...rest]]/route.ts");
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(route, m).toContain(`export const ${m} = gated(connectorGone);`);
    expect(readdirSync(join(ROOT, "src/app/api/connector"))).toEqual(["[[...rest]]"]);
  });
});

describe("card #1094: a Settings tab from before the removal still saves", () => {
  it("the five retired keys are dropped unread; any other unknown key is still refused", async () => {
    const { parseMergeSettings, MERGE_SETTINGS_DEFAULTS } = await import("@/lib/merge-settings");
    const { RETIRED_KEYS } = await import("@/lib/retired-settings");
    const old = { ...MERGE_SETTINGS_DEFAULTS, connectorEnabled: true, connectorKeyDays: 90, connectorFileHours: 24, connectorGetKeyDays: 7, connectorWritesMinutes: 60 };
    const r = parseMergeSettings(old);
    expect(r.ok).toBe(true);
    if (r.ok) for (const k of RETIRED_KEYS) expect(k in r.value, k).toBe(false);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, somethingElse: 1 })).toEqual({ ok: false, error: "Unknown setting: somethingElse." });
    for (const k of RETIRED_KEYS) expect(k in MERGE_SETTINGS_DEFAULTS, k).toBe(false);
  });
});

describe("card #1094: nothing of the connector is left in the app", () => {
  const tree = (dir: string): string[] => readdirSync(join(ROOT, dir)).flatMap((n) => {
    const p = join(dir, n);
    if (n === "__tests__" || n === "generated" || n.endsWith(".generated.ts")) return [];
    return statSync(join(ROOT, p)).isDirectory() ? tree(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
  // What may still name it: the 410 route and the middleware's pass to it (with its Bearer test), the retired settings
  // a stale Settings tab sends and an older backup holds, and the name of card #1095's drop, which the build requires.
  const ALLOWED = new Set(["src/app/api/connector/[[...rest]]/route.ts", "src/lib/connector-gone.ts", "src/middleware.ts", "src/lib/connector-bearer.ts", "src/lib/retired-settings.ts", "src/lib/schema-version.ts"]);

  it("no source file outside those names the connector", () => {
    const left = tree("src").map((p) => relative(ROOT, join(ROOT, p))).filter((p) => !ALLOWED.has(p) && /connector|Get from YoSched|Send to YoSched|sent-file/i.test(read(p)));
    expect(left).toEqual([]);
  });

  it("the removed files are gone", () => {
    for (const f of ["src/app/connector-dialog.tsx", "src/app/connector-keys-list.tsx", "src/lib/connector-macro.ts", "src/lib/connector-key.ts", "src/lib/sent-file-client.ts",
      "src/app/api/schedule/merge/connector-keys", "src/app/api/schedule/merge/connector-writes", "src/app/api/schedule/merge/sent-file", "src/app/api/settings/connector-keys"]) {
      expect(existsSync(join(ROOT, f)), f).toBe(false);
    }
  });

  it("no Connect… in either menu; no sent line or Get in Import and Export; no connector panel in Settings", () => {
    expect(read("src/app/import-export-menu.tsx")).not.toContain("Connect…");
    expect(read("src/app/fm-more-menu.tsx")).not.toContain("Connect…");
    expect(read("src/app/schedule-grid.tsx")).not.toMatch(/showConnector|canConnect|ConnectorDialog/);
    expect(read("src/app/export-dialog.tsx")).not.toMatch(/data-export-sent|data-export-prepare-get|data-export-get-ready/);
    expect(read("src/app/merge-file-dialog.tsx")).not.toMatch(/data-merge-sent/);
    expect(read("src/app/settings/file-merge-section.tsx")).not.toMatch(/Spreadsheet connector|AdminKeysList/);
  });
});
