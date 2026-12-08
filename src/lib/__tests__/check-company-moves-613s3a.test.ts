import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #613 slice 3a: the rollback guard. deploy.sh runs scripts/check-company-moves.sh on the server right after
// git pull: while a company is frozen for its move, a build whose tree lacks the company_moves migration (so it
// would not enforce the freeze) is refused, naming the company. Run with bash, the way deploy does, against a
// private embedded Postgres (never the live database), with a private HOME and no DATABASE_URL inherited.

const ROOT = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(ROOT, "scripts/check-company-moves.sh");
const CX = "cxxxxxxxxxxxxxxxxxxxxxxxx";
let pg: TestPg;
let work: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

/** A checkout of an older tree: the directory migrations without company_moves, the installed modules linked. */
function oldCheckout(): string {
  const dir = mkdtempSync(path.join(work, "old-"));
  mkdirSync(path.join(dir, "prisma/dir/migrations/20261201000000_other_servers_613"), { recursive: true });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}
function envFile(url: string, quote: "" | '"' | "'" = ""): string {
  const f = path.join(mkdtempSync(path.join(work, "env-")), ".env");
  writeFileSync(f, `AUTH_URL=x\nDATABASE_URL=${quote}${url}${quote}\nOTHER=1\n`);
  return f;
}
function run(checkout: string, env: string) {
  const r = spawnSync("bash", [SCRIPT, checkout, env], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", HOME: work } as unknown as NodeJS.ProcessEnv,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  work = mkdtempSync(path.join(tmpdir(), "ys-moves-check-"));
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'north', 'Example North', 'active', now())`, [CX]);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #613 3a: the deploy's company-moves check", () => {
  it("passes an older tree while no move is recorded", () => {
    const r = run(oldCheckout(), envFile(pg.url));
    expect(r.code).toBe(0);
    expect(r.out).toContain("none recorded");
  });

  it("passes an older tree when the table does not exist yet (a database from before this slice)", async () => {
    await q(`CREATE DATABASE before_moves`);
    const r = run(oldCheckout(), envFile(pg.url.replace(/\/ys$/, "/before_moves")));
    expect(r.code).toBe(0);
    expect(r.out).toContain("none recorded");
  });

  it("with a frozen company: passes this tree (it has the migration) without asking the database", async () => {
    await q(`INSERT INTO yosched_dir.company_moves ("companyId", "toName", "toAddress", "updatedAt") VALUES ($1, 'Example South', 'https://south.example.com', now())`, [CX]);
    try {
      const r = run(ROOT, path.join(work, "no-such.env"));
      expect(r.code).toBe(0);
      expect(r.out).toContain("this build reads them");
    } finally { await q(`DELETE FROM yosched_dir.company_moves`); }
  });

  it.each(["", '"', "'"] as const)("with a frozen company: refuses an older tree, naming the company (URL quoted with [%s])", async (quoted) => {
    await q(`INSERT INTO yosched_dir.company_moves ("companyId", "toName", "toAddress", "updatedAt") VALUES ($1, 'Example South', 'https://south.example.com', now())`, [CX]);
    try {
      const r = run(oldCheckout(), envFile(pg.url, quoted));
      expect(r.code).toBe(1);
      expect(r.err).toContain(`"Example North"`);
      expect(r.err).toMatch(/frozen for a move/);
      // Nothing of the connection string is printed.
      expect(r.out + r.err).not.toContain("t612");
    } finally { await q(`DELETE FROM yosched_dir.company_moves`); }
  });

  it("refuses an older tree when the settings file is missing, or has no DATABASE_URL", () => {
    const missing = run(oldCheckout(), path.join(work, "no-such.env"));
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/can't read the service settings file/);
    const f = path.join(mkdtempSync(path.join(work, "env-")), ".env");
    writeFileSync(f, "AUTH_URL=x\n");
    const empty = run(oldCheckout(), f);
    expect(empty.code).toBe(1);
    expect(empty.err).toMatch(/no DATABASE_URL/);
  });

  // Review #5415: an address node can't parse fails closed like any other, and nothing of it is printed.
  it.each(["postgresql://user-1:t612secret@[bad/ys", "not a url t612secret", "'postgresql://user-1:t612secret@127.0.0.1:1/ys\""])(
    "fails closed on an address it can't use, printing none of it (%s)", (url) => {
      const r = run(oldCheckout(), envFile(url));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/could not be asked/);
      expect(r.out + r.err).not.toContain("t612secret");
    });

  it("fails closed when the database can't be asked", () => {
    const r = run(oldCheckout(), envFile("postgresql://nobody:wrong@127.0.0.1:1/ys"));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/could not be asked/);
    expect(r.out + r.err).not.toContain("wrong@");
  });

  it("deploy.sh runs it on the server right after git pull, before install, generate and the migrations", () => {
    const src = readFileSync(path.join(ROOT, "deploy.sh"), "utf8");
    const remote = src.slice(src.indexOf("<< 'REMOTE'"));
    const call = remote.indexOf(`bash scripts/check-company-moves.sh "$HOME/YoSched" "$HOME/YoSched/.env"`);
    expect(call).toBeGreaterThan(remote.indexOf("git pull --ff-only"));
    expect(call).toBeLessThan(remote.indexOf("pnpm install --frozen-lockfile"));
    expect(call).toBeLessThan(remote.indexOf("prisma migrate deploy"));
  });
});
