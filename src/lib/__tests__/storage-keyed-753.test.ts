import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, validateDirectoryPayload, dirMigrations, type DirectoryPayload } from "../backup/directory";
import { readySchemasForDeploy, otherSchemas } from "../deploy/schedules-deploy";

// Card #753 slice C (C1, 0.689.0): the first schedule's data may live in public (today) or in its own
// s_<id> area (after the move C2 makes). Every special case is keyed on the storage, never on the id, so
// a file made after the move validates and restores on this release. Private embedded Postgres only.

const ROOT = path.resolve(__dirname, "../../..");
let pg: TestPg;
const q = (sql: string, params: unknown[] = []) => pg.admin.query(sql, params);
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
});
const codec = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const meta = { appVersion: "t", createdAt: "2026-12-07T00:00:00Z" };
const MAIN = "smain0000000000000000000";
const CO = "cmain0000000000000000000";
const SB = "sb0000000000000000000000";

async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  return structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
}

beforeAll(async () => {
  pg = await startTestPg(["public", `s_${SB}`], ["public", `s_${SB}`], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()), ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "updatedAt") VALUES ('uadmin', 'Admin', 'gadmin', true, now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Admin', 'hash-admin', true, now())`);
  await q(`UPDATE public.users SET "loginId" = 'ladmin' WHERE id = 'uadmin'`);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'b', 'B', $3, 'ready', now())`, [SB, CO, `s_${SB}`]);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #753 C1.1: the logins-backup check is keyed on storage", () => {
  it("accepts the first schedule in public or in its own area; any other storage is damaged", async () => {
    const good = await file();
    const migs = await dirMigrations(asDb());
    expect(() => validateDirectoryPayload(structuredClone(good), migs)).not.toThrow();
    const moved = structuredClone(good);
    moved.directory!.schedules.find((s) => s.id === MAIN)!.schemaName = `s_${MAIN}`;
    expect(() => validateDirectoryPayload(moved, migs)).not.toThrow();
    for (const bad of ["s_main", `s_${SB}`, `s_${MAIN}x`, "pg_catalog"]) {
      const p = structuredClone(good);
      p.directory!.schedules.find((s) => s.id === MAIN)!.schemaName = bad;
      expect(() => validateDirectoryPayload(p, migs), bad).toThrow(/storage name|repeats a schedule/);
    }
    const other = structuredClone(good);
    other.directory!.schedules.find((s) => s.id === SB)!.schemaName = "public";
    expect(() => validateDirectoryPayload(other, migs)).toThrow(/storage name|repeats a schedule/);
  }, 60_000);

  it("a file whose first schedule (moved) was erased validates, and its tombstone restores as an ordinary one", async () => {
    const good = await file();
    const migs = await dirMigrations(asDb());
    const p = structuredClone(good);
    const d = p.directory!;
    const s = d.schedules.find((x) => x.id === MAIN)!;
    d.schedules = d.schedules.filter((x) => x.id !== MAIN);
    const addr = d.scheduleAddresses.filter((a) => a.scheduleId === MAIN);
    d.scheduleAddresses = d.scheduleAddresses.filter((a) => a.scheduleId !== MAIN);
    p.schedules = (p.schedules ?? []).filter((id) => id !== MAIN);
    p.links = (p.links ?? []).filter((l) => l.scheduleId !== MAIN);
    p.counts.links = p.links.length;
    d.erased!.schedules.push({ id: MAIN, companyId: s.companyId, slug: s.slug, name: s.name, deletedAt: "2026-12-01T00:00:00.000Z", deletedWithCompany: false, erasedAt: "2026-12-02T00:00:00.000Z" });
    d.erased!.scheduleAddresses.push(...addr.map((a) => ({ companyId: a.companyId, slug: a.slug, scheduleId: MAIN })));
    expect(() => validateDirectoryPayload(structuredClone(p), migs)).not.toThrow();

    // insertTombstones on a server that lacks the schedule: it is reserved under s_<id> like any other.
    const { insertTombstones } = await import("../backup/directory-meta");
    await q("BEGIN");
    try {
      await q(`DELETE FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1`, [MAIN]);
      await q(`ALTER TABLE yosched_dir.schedules DISABLE TRIGGER USER`);
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [MAIN]);
      await q(`ALTER TABLE yosched_dir.schedules ENABLE TRIGGER USER`);
      const r = await insertTombstones(asDb(), d.erased!);
      expect(r.reserved).toBe(1);
      expect((await q(`SELECT status, "schemaName" FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0]).toEqual({ status: "erased", schemaName: `s_${MAIN}` });
    } finally {
      await q("ROLLBACK");
    }
  }, 60_000);
});

describe("card #753 C1.7: the deploy check", () => {
  it("public need not be ready, and zero ready schedules is fine", async () => {
    expect(await readySchemasForDeploy(asDb())).toEqual(["public", `s_${SB}`]);
    await q(`UPDATE yosched_dir.schedules SET "status" = 'archived' WHERE id = $1`, [MAIN]);
    try {
      expect(await readySchemasForDeploy(asDb())).toEqual([`s_${SB}`]);
      expect(otherSchemas([`s_${SB}`])).toEqual([`s_${SB}`]);
      await q(`UPDATE yosched_dir.schedules SET "status" = 'archived' WHERE id = $1`, [SB]);
      expect(await readySchemasForDeploy(asDb())).toEqual([]);
    } finally {
      await q(`UPDATE yosched_dir.schedules SET "status" = 'ready'`);
    }
  }, 60_000);
});

describe("card #753 C1.5: a schedule backup needs no user who manages users", () => {
  it("a schedule with no users:edit user, or no users at all, backs up and the file validates", async () => {
    const { readCatalog, appliedMigrations, buildPayload } = await import("../backup/engine");
    const { validatePayload } = await import("../backup/tables");
    const build = async () => {
      const d = asDb();
      const cat = await readCatalog(d);
      const p = await buildPayload(d, cat, await appliedMigrations(d), codec, meta);
      return { p, cat, migs: await appliedMigrations(d) };
    };
    await q("BEGIN");
    try {
      await q(`UPDATE public.users SET "groupId" = 'gstaff'`);
      let b = await build();
      expect(() => validatePayload(structuredClone(b.p), b.cat, b.migs)).not.toThrow();
      await q(`DELETE FROM public.users`);
      b = await build();
      expect(() => validatePayload(structuredClone(b.p), b.cat, b.migs)).not.toThrow();
    } finally {
      await q("ROLLBACK");
    }
  }, 60_000);
});

describe("card #753 C1.1: no code keys a special case on the first schedule's id", () => {
  it("FIRST_SCHEDULE_ID is compared only where the allow-list says", () => {
    const allow = new Set([
      "src/lib/directory/first-schedule.ts", // its definition
      "src/lib/backup/directory-meta.ts", // the storage check of a pre-move file
      "src/test-setup.ts", // the unit tests' default schedule
      "src/app/schedule-shell.tsx", // the old shared browser keys belong to that schedule
      "prisma/schedule-url.ts", // seed and one-off scripts default to it (card #762)
      "src/lib/deploy/move-first-schedule.ts", // the move of that one schedule out of public (slice C)
      "prisma/deploy-schedules.ts", // its command, which reads where that schedule ended up
    ]);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const n of readdirSync(path.join(ROOT, dir))) {
        const rel = `${dir}/${n}`;
        if (n === "node_modules" || n === "__tests__" || n.endsWith(".generated.ts")) continue;
        if (statSync(path.join(ROOT, rel)).isDirectory()) { walk(rel); continue; }
        if (!/\.(ts|tsx)$/.test(n)) continue;
        const src = readFileSync(path.join(ROOT, rel), "utf8");
        if (/FIRST_SCHEDULE_ID|smain0000000000000000000/.test(src) && !allow.has(rel)) hits.push(rel);
      }
    };
    walk("src"); walk("prisma");
    expect(hits).toEqual([]);
    expect(readFileSync(path.join(ROOT, "src/app/schedule-shell.tsx"), "utf8")).not.toMatch(/schemaName === "public"/);
  });
});
