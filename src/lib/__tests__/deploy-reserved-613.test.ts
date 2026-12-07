import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "@/lib/backup/engine";
import { refuseReservedCompanyAddresses, DeployRefusedError } from "@/lib/deploy/schedules-deploy";

// Card #613 slice 1: /admin/servers and /admin/companies are pages now, so a company there would be
// hidden. The deploy refuses (before the build) while a company that is here or deleted (restorable)
// uses one of the company-only reserved addresses. An old (retired) address and an erased company's
// tombstone only reserve or forward, so they pass (as the server backup's own check does). REAL Postgres
// (a private embedded server; never the live database).

const ROOT = path.resolve(__dirname, "../../..");
const CX = "cxxxxxxxxxxxxxxxxxxxxxxxx";
let pg: TestPg;
const db = (): Db => ({
  query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
  exec: async (sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rowCount ?? 0,
});
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => { pg = await startTestPg(["public"]); }, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function withCompany(slug: string, extra: { deleted?: boolean; erased?: boolean; retired?: string } = {}, body: () => Promise<void>) {
  const id = extra.erased ? `ce${slug}`.padEnd(25, "e") : CX;
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "deletedAt", "erasedAt", "updatedAt") VALUES ($1, $2, 'Example', $3, $4, $5, now())`,
    [id, slug, extra.erased ? "erased" : "active", extra.deleted || extra.erased ? new Date() : null, extra.erased ? new Date() : null]);
  // (A database trigger records the company's current address.)
  if (extra.retired) await q(`INSERT INTO yosched_dir.company_addresses (slug, "companyId", live) VALUES ($1, $2, false)`, [extra.retired, id]);
  try { await body(); } finally {
    // An erased company's row is kept for good (database triggers refuse its change and its delete), so
    // it gets its own id and stays.
    if (!extra.erased) {
      await q(`DELETE FROM yosched_dir.company_addresses WHERE "companyId" = $1`, [id]);
      await q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [id]);
    }
  }
}

describe("card #613: the deploy check refuses a company at a reserved address", () => {
  it("passes with ordinary addresses", async () => {
    await expect(refuseReservedCompanyAddresses(db())).resolves.toBeUndefined();
    await withCompany("example-health", {}, async () => { await expect(refuseReservedCompanyAddresses(db())).resolves.toBeUndefined(); });
  });
  it.each(["servers", "companies", "server"])("refuses a company here at %s, naming it and saying to rename it first", async (slug) => {
    await withCompany(slug, {}, async () => {
      const e = await refuseReservedCompanyAddresses(db()).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DeployRefusedError);
      expect((e as Error).message).toContain(`/${slug}`);
      expect((e as Error).message).toMatch(/rename/i);
    });
  });
  it.each(["servers", "companies"])("refuses a deleted company at %s (Restore would bring it back there)", async (slug) => {
    await withCompany(slug, { deleted: true }, async () => {
      await expect(refuseReservedCompanyAddresses(db())).rejects.toBeInstanceOf(DeployRefusedError);
    });
  });
  it.each(["servers", "companies"])("passes an old (retired) address %s", async (slug) => {
    await withCompany("example-health", { retired: slug }, async () => { await expect(refuseReservedCompanyAddresses(db())).resolves.toBeUndefined(); });
  });
  // Last: the tombstone stays (its address stays reserved here).
  it.each(["servers", "companies"])("passes an erased company's tombstone at %s", async (slug) => {
    await withCompany(slug, { erased: true }, async () => { await expect(refuseReservedCompanyAddresses(db())).resolves.toBeUndefined(); });
  });
  it("the deploy tool's check runs it before reading the schedules", () => {
    const src = readFileSync(path.join(ROOT, "prisma/deploy-schedules.ts"), "utf8");
    const check = src.slice(src.indexOf('cmd === "check"'));
    expect(check.indexOf("refuseReservedCompanyAddresses(db)")).toBeGreaterThan(0);
    expect(check.indexOf("refuseReservedCompanyAddresses(db)")).toBeLessThan(check.indexOf("readySchemasForDeploy(db)"));
  });
});
