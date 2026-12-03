import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

// Card #319: every write that changes how a login proves who it is (password, two-factor)
// moves its session version, ending every session and trusted-device cookie issued before.
const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");
const BUMP = /sessionVersion:\s*\{\s*increment:\s*1\s*\}/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (n === "__tests__" || n === "generated" || n === "node_modules") return [];
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}

// Card #612 S2: sign-in details live in the directory login, written ONLY by
// src/lib/directory/logins.ts; every route goes through its functions.
const LOGINS = "lib/directory/logins.ts";
function fnBody(src: string, name: string): string {
  const i = src.indexOf(`export async function ${name}(`);
  expect(i, name).toBeGreaterThan(-1);
  const next = src.indexOf("\nexport ", i + 1);
  return src.slice(i, next === -1 ? undefined : next);
}

describe("session version moves on every credential change (card #319)", () => {
  it.each(["setOwnPassword", "enrollOwnTotp", "disableOwnTotp", "adminSetPassword", "adminResetTotp", "adminSetEmail"])(
    "logins.ts %s bumps it", (name) => {
      expect(fnBody(read(LOGINS), name)).toMatch(BUMP);
    });

  it.each([
    ["app/api/auth/password/route.ts", "setOwnPassword("],
    ["app/api/auth/totp/route.ts", "enrollOwnTotp("],
    ["app/api/auth/totp/route.ts", "disableOwnTotp("],
    ["app/api/users/generate-password/route.ts", "adminSetPassword("],
    ["app/api/users/reset-totp/route.ts", "adminResetTotp("],
    ["app/api/users/route.ts", "adminSetPassword("],
    ["app/api/users/route.ts", "adminSetEmail("],
  ])("%s writes through %s", (rel, call) => {
    expect(read(rel)).toContain(call);
  });

  it("users/reset detaches the row instead (it no longer gives access, so no session of it passes getSession)", () => {
    expect(read("app/api/users/reset/route.ts")).toMatch(/loginId:\s*null/);
  });

  it("no other file writes sign-in details: no users-row write names a credential column, no other file writes a login", () => {
    const CRED = /\b(email|passwordHash|totpSecret|totpEnabled|failedAttempts|lockedUntil|mustChangePassword|sessionVersion)\b\s*[:,}]/;
    const USER_WRITE = /\b(prisma|tx|db)\.user\.(create|createMany|update|updateMany|upsert)\(/g;
    const offenders: string[] = [];
    for (const rel of walk(SRC).map((f) => path.relative(SRC, f))) {
      const src = read(rel);
      for (const m of src.matchAll(USER_WRITE)) {
        const call = src.slice(m.index!, m.index! + 400);
        const dataAt = call.indexOf("data:");
        // The data object up to the select or the call's end (each write here is short).
        const data = dataAt === -1 ? "" : call.slice(dataAt, call.search(/select:|\}\);/) > dataAt ? call.search(/select:|\}\);/) : undefined);
        if (CRED.test(data)) offenders.push(`${rel}: ${call.split("\n")[0]}`);
      }
      if (rel !== LOGINS && /\.login\.(create|update|updateMany|upsert|delete|deleteMany)\(/.test(src)) offenders.push(`${rel}: writes a login`);
    }
    expect(offenders).toEqual([]);
  });
});
