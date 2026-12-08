import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { userInfo } from "node:os";

// Card #613 slice 4: the server half of deploy.sh is scripts/server-update.sh, run on any server from its own checkout.
// deploy.sh (our staging) only pulls and runs it, so staging and a new server run the same steps in the same order.
const ROOT = path.resolve(__dirname, "../../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const UPDATE = "scripts/server-update.sh";

// The steps of deploy.sh's ssh block before this slice, in order (after its git pull), plus the first install's
// database step (review #5458), which does nothing on a database with tables.
const STEPS = [
  "company moves", "pnpm install", "public address", "prisma generate", "prisma migrate (directory)",
  "first install (a new, empty database only)", "check schedules",
  "build", "link static assets into standalone", "prisma migrate", "check schedules after the migrations", "service host",
  "stop the app, move the first schedule (once), start the app", "migrate schedules made during the deploy", "verify",
];

describe("card #613 s4: one update script for every server", () => {
  it("runs the old steps in the same order, and parses", () => {
    expect(existsSync(path.join(ROOT, UPDATE))).toBe(true);
    const s = read(UPDATE);
    const seen = [...s.matchAll(/^echo "--- (.+)"$/gm)].map((m) => m[1]);
    expect(seen).toEqual(STEPS);
    execFileSync("bash", ["-n", path.join(ROOT, UPDATE)]);
    expect(s).toMatch(/^set -euo pipefail$/m);
    // The caller pulls, so the script that runs is the pulled one.
    expect(s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n")).not.toMatch(/git pull/);
  });

  it("works from its own checkout: no home-folder path, host or person", () => {
    const s = read(UPDATE);
    expect(s).toMatch(/^REPO="\$\(cd "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/\.\." && pwd\)"$/m);
    expect(s).toMatch(/^cd "\$REPO"$/m);
    expect(s).not.toMatch(/~\/YoSched|\$HOME\/YoSched|yosched-staging/);
    expect(s).not.toContain(userInfo().username);
    for (const use of [/check-company-moves\.sh "\$REPO" "\$REPO\/\.env"/, /check-public-address\.ts "\$REPO\/\.env"/,
      /ensure-service-host\.sh "\$REPO\/\.env"/, /--working-directory="\$REPO"/, /move-first-schedule\.sh" "\$REPO" "\$\(id -un\)"/]) {
      expect(s).toMatch(use);
    }
  });

  it("deploy.sh's ssh block only pulls and runs the script", () => {
    const d = read("deploy.sh");
    const block = d.slice(d.indexOf("<< 'REMOTE'"), d.lastIndexOf("REMOTE"));
    const lines = block.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    expect(lines).toEqual([
      "set -euo pipefail", "cd ~/YoSched", 'echo "--- git pull"', "git pull --ff-only", "bash scripts/server-update.sh",
    ]);
  });

  it("the service file example has placeholders only", () => {
    const u = read("ops/yosched-app.service.example");
    expect(u).toMatch(/^User=<service-user>$/m);
    expect(u).toMatch(/^WorkingDirectory=<checkout>\/\.next\/standalone$/m);
    expect(u).toMatch(/^EnvironmentFile=<checkout>\/\.env$/m);
    expect(u).toMatch(/^ExecStart=\/usr\/bin\/node server\.js$/m);
    expect(u).not.toMatch(/\/home\//);
    expect(u).not.toContain(userInfo().username);
  });

  it("package.json: Prisma's Node range and the first-admin command", () => {
    const p = JSON.parse(read("package.json"));
    expect(p.engines?.node).toBe("^20.19 || ^22.12 || >=24.0");
    expect(p.scripts["server:first-admin"]).toBe("tsx scripts/first-admin.ts");
  });
});
