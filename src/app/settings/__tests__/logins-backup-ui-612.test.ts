import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #612 S2a r1: the logins backup in the UI. The download shows only for a server
// administrator (the route refuses anyone else); first-run setup takes the logins file first,
// then asks for the schedule's file with the same setup code.
const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the logins backup in the UI", () => {
  it("Settings offers the download to server administrators only, from its own route", () => {
    const panel = src("app/settings/backup-panel.tsx");
    expect(panel).toMatch(/status\?\.isServerAdmin && \(/);
    expect(panel).toMatch(/"\/api\/backup\/directory"/);
    expect(src("app/api/backup/status/route.ts")).toMatch(/isServerAdmin: isServerAdmin === true/);
  });
  it("first-run setup moves on to the schedule's file after the logins file", () => {
    const page = src("app/setup/restore/page.tsx");
    expect(page).toMatch(/body\?\.kind === "directory"/);
    expect(page).toMatch(/Now choose the schedule&apos;s backup file/);
  });
});
