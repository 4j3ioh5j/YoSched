import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #753 slice F (PLAN r2, UI): "Restore this schedule" on the admin schedule page posts to the schedule's own
// restore route, lists that schedule's safety copies, and says what it did, including that the file's old sign-in
// rules were left alone (only a Server Admin's restore applies them). Settings says the same after its restore.

const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the admin schedule page restores the schedule, slice F", () => {
  it("says where the data came from, names the safety copy, and says when sign-in rules were left alone", async () => {
    const { scheduleRestoreText } = await import("@/app/admin/[company]/[schedule]/restore-schedule");
    const { SIGN_IN_RULES_SKIPPED } = await import("@/lib/backup/reminder");
    expect(SIGN_IN_RULES_SKIPPED).toBe("Sign-in rules belong to the server; a Server Admin sets them.");
    const skipped = scheduleRestoreText("Days", { from: "company", safetyFile: "pre-restore-a.yosched-backup", signInRulesSkipped: true });
    expect(skipped.join(" ")).toMatch(/Days was restored from its part of the company backup\./);
    expect(skipped.join(" ")).toMatch(/"pre-restore-a\.yosched-backup"/);
    expect(skipped.join(" ")).toMatch(/sign in again/);
    expect(skipped).toContain(SIGN_IN_RULES_SKIPPED);
    const plain = scheduleRestoreText("Days", { from: "schedule", safetyFile: "pre-restore-b.yosched-backup", signInRulesSkipped: false });
    expect(plain.join(" ")).toMatch(/from the schedule's backup file\./);
    expect(plain).not.toContain(SIGN_IN_RULES_SKIPPED);
    expect(scheduleRestoreText("Days", { from: "server", safetyFile: null, signInRulesSkipped: false }).join(" ")).toMatch(/from its part of the server backup\./);
  });

  it("posts to the schedule's restore route with its id and lists its safety copies there", () => {
    const panel = src("app/admin/[company]/[schedule]/restore-schedule.tsx");
    expect(panel).toMatch(/"\/api\/dir\/schedules\/backup-restore\?scheduleId=" \+ encodeURIComponent\(schedule\.id\)/);
    expect(panel).toMatch(/req\.upload\(path, f\)/);
    expect(panel).toMatch(/name="keyfile"/);
    expect(panel).toMatch(/f\.set\("saved", source\)/);
    expect(panel).toMatch(/CONFIRM_WORD/);
    const view = src("app/admin/[company]/[schedule]/schedule-view.tsx");
    expect(view).toMatch(/toggle\("restore-schedule"\)/);
    expect(view).toMatch(/open === "restore-schedule" && <RestoreSchedule /);
  });
});

describe("Settings says when a restore left the sign-in rules alone, slice F", () => {
  it("adds the sentence only when the answer says so", async () => {
    const { restoredText } = await import("@/app/settings/backup-panel");
    const { SIGN_IN_RULES_SKIPPED } = await import("@/lib/backup/reminder");
    expect(restoredText({ safetyFile: "pre-restore-c.yosched-backup", signInRulesSkipped: true })).toContain(SIGN_IN_RULES_SKIPPED);
    expect(restoredText({ safetyFile: "pre-restore-c.yosched-backup", signInRulesSkipped: false })).not.toContain(SIGN_IN_RULES_SKIPPED);
    expect(restoredText({ safetyFile: "pre-restore-c.yosched-backup" })).toMatch(/"pre-restore-c\.yosched-backup"/);
  });

  it("the restore text says only a Server Admin's restore applies an older file's sign-in rules", () => {
    expect(src("app/settings/backup-panel.tsx")).toMatch(/when a Server Admin restores it, a backup made by an older YoSched can make them stricter/);
  });
});
