import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #612 S2a r1: the logins backup in the UI. The download shows only for a server
// administrator (the route refuses anyone else); first-run setup takes the logins file first,
// then asks for the schedule's file with the same setup code.
const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the logins backup in the UI", () => {
  // Card #753 slice A: the download and the restore moved to Admin › Server (server administrators only).
  it("Admin › Server offers the download, from its own route", () => {
    const panel = src("app/admin/server/logins-backup-panel.tsx");
    expect(panel).toMatch(/"\/api\/backup\/directory"/);
    expect(src("app/api/backup/status/route.ts")).toMatch(/isServerAdmin: isServerAdmin === true/);
  });
  it("after a logins restore the page goes to the sign-in page under the app's base path", () => {
    const panel = src("app/admin/server/logins-backup-panel.tsx");
    expect(panel).toMatch(/window\.location\.href = `\$\{BASE_PATH\}\/login`/);
    // No page sends the browser to a bare root path: the app lives under BASE_PATH.
    expect(panel).not.toMatch(/location\.(href\s*=|assign\(|replace\()\s*["'`]\//);
  });
  it("first-run setup moves on to the schedule's file after the logins file", () => {
    const page = src("app/setup/restore/page.tsx");
    expect(page).toMatch(/body\?\.kind === "directory"/);
    // Card #690: the page shows firstRunLoginsText(counts), which ends with this prompt.
    expect(page).toMatch(/firstRunLoginsText\(body\.counts[,)]/);
    expect(src("lib/backup/first-run-text.ts")).toMatch(/Now choose the schedule's backup file/);
  });
  it("card #753 C2: a logins file that finished setup (the answer says done) shows Sign in, not the schedule step", () => {
    const page = src("app/setup/restore/page.tsx");
    expect(page).toMatch(/firstRunLoginsText\(body\.counts, finished[,)]/); // card #753 E1 adds the server-file flag
    expect(page).toMatch(/const finished = body\?\.done === true/);
    expect(page).toMatch(/if \(finished\) \{ setDoneText\(/);
    expect(page).toMatch(/\{doneText\} <Link href="\/login"/);
  });
});

describe("card #686: the logins restore text points to the rebuild", () => {
  it("skipped companies and schedules: a server administrator can rebuild them on the Server maintenance page under Admin", async () => {
    const { readFileSync } = await import("node:fs");
    const ui = readFileSync("src/app/admin/server/logins-backup-panel.tsx", "utf8");
    expect(ui).not.toMatch(/recreated yet/);
    // Card #753: the restore is on the Server maintenance page itself now.
    expect(ui).toContain("companies or schedules this server doesn't have skipped (rebuild them further down this page, under Server maintenance)");
    // Card #753 E2: the whole-server restore makes the missing ones itself (E1's intro sent them to Rebuild first).
    expect(ui).toContain("The whole server also makes the companies and schedules in the file that this server doesn&apos;t have.</p>");
  });
});
