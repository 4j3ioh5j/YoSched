import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { REQUIRED_MIGRATION } from "@/lib/schema-version";

// Card #612: source rules for several schedules in one database.
const SRC = path.resolve(__dirname, "../..");
const ROOT = path.resolve(SRC, "..");

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === "generated" || name === "__tests__" || name === "node_modules") continue;
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("card #612 source rules", () => {
  it("every advisory lock goes through the schedule-scoped helper", () => {
    const offenders = files(SRC)
      .filter((f) => !f.endsWith(path.join("lib", "advisory-lock.ts")))
      // Card #612 S3a: the server-admins lock spans every schedule (the key assert_usable_server_admin takes).
      .filter((f) => !f.endsWith(path.join("lib", "directory", "dir-write.ts")))
      // Card #612 S3b: the provisioning lock is server-wide too (one schedule made at a time, and the
      // deploy's pass waits for it); its lock and unlock live only in this file.
      .filter((f) => !f.endsWith(path.join("lib", "directory", "provision-lock.ts")))
      // Card #613 slice 4: a new server's first install builds public before any schedule exists, once per
      // database; its lock and unlock live only in this file.
      .filter((f) => !f.endsWith(path.join("lib", "deploy", "first-install.ts")))
      .filter((f) => /pg_(try_)?advisory/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it("REQUIRED_MIGRATION is the newest schedule migration", () => {
    const names = readdirSync(path.join(ROOT, "prisma", "migrations"))
      .filter((n) => statSync(path.join(ROOT, "prisma", "migrations", n)).isDirectory())
      .sort();
    expect(REQUIRED_MIGRATION).toBe(names.at(-1));
  });

  it("only lib/prisma.ts opens a schedule database client", () => {
    const offenders = files(SRC)
      .filter((f) => !f.endsWith(path.join("lib", "prisma.ts")))
      .filter((f) => /new PrismaClient\(|new pg\.Pool\(/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f))
      .filter((f) => f !== path.join("lib", "directory", "client.ts"));
    expect(offenders).toEqual([]);
  });
});
