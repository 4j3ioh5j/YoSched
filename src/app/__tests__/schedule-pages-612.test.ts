import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #612 S3a: /go, /schedules and the header's switcher (source rules; goDestination and
// schedulesForLogin have their own tests).
const APP = path.resolve(__dirname, "..");
const read = (f: string) => readFileSync(path.join(APP, f), "utf8");

describe("card #612 S3a: entering a schedule", () => {
  it("/go: the directory session, a checked ?to=, the cookie, the login's schedules → goDestination", () => {
    const go = read("go/page.tsx");
    expect(go).toMatch(/getDirectorySession\(\)/);
    expect(go).toMatch(/safeGoTarget\(/);
    expect(go).toMatch(/LAST_SCHEDULE_COOKIE/);
    // Card #613 3c: the login's schedules minus those of a company switched to another server.
    expect(go).toMatch(/const \{ mine, movedTo \} = await goSchedules\(r\.loginId\);/);
    expect(go).toMatch(/goDestination\(to, last, mine\)/);
    expect(go).not.toMatch(/from "@\/lib\/prisma"/);
  });
  it("/schedules lists only the login's schedules, with plain links (a full page load)", () => {
    const page = read("schedules/page.tsx");
    expect(page).toMatch(/schedulesForLogin\(r\.loginId\)/);
    expect(page).toMatch(/<a href=\{`\$\{BASE_PATH\}\//);
    expect(page).not.toMatch(/from "next\/link"/);
    expect(page).not.toMatch(/from "@\/lib\/prisma"/);
  });
  it("the switcher shows for 2 or more and switches with a full page load", () => {
    const nav = read("nav-header.tsx");
    expect(nav).toMatch(/schedule\.schedules\.length >= 2/);
    expect(nav).toMatch(/window\.location\.assign\(`\$\{BASE_PATH\}\$\{e\.target\.value\}\/`\)/);
    expect(read("schedule-shell.tsx")).toMatch(/schedulesForLogin\(s\.loginId\)/);
  });
});
