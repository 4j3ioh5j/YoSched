import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #679: a schedule's backup and restore cover that one schedule. Sign-ins (passwords,
// two-factor keys), other schedules and the server's security settings are in the logins backup.
// The Settings text must not tell an administrator that a schedule restore replaces "everything".
const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the backup and restore text describes one schedule", () => {
  const panel = src("app/settings/backup-panel.tsx");
  const page = src("app/settings/settings-page.tsx");

  it("the restore text says it replaces this schedule only, and leaves sign-ins alone", () => {
    expect(panel).not.toMatch(/ALL of YoSched/);
    expect(panel).not.toMatch(/including logins/);
    expect(panel).toMatch(/replaces this schedule&apos;s data and settings/);
    expect(panel).toMatch(/Sign-ins and other schedules stay as they are/);
    expect(panel).toMatch(/each other schedule from its own backup/);
    // An older backup may tighten the security settings (server-settings-restore.ts), never loosen them.
    expect(panel).toMatch(/a backup made by an older YoSched can make them stricter/);
  });

  it("the confirm label names this schedule, not everything", () => {
    expect(panel).not.toMatch(/to replace everything/);
    expect(panel).toMatch(/Type \{CONFIRM_WORD\} to replace this schedule&apos;s data:/);
  });

  it("the section description says a backup holds this schedule, not the logins", () => {
    expect(page).not.toMatch(/all of YoSched's data and settings, including logins/);
    expect(page).toMatch(/this schedule's data and settings/);
    // Sign-in history is in no backup at all (src/lib/backup/directory.ts).
    expect(page).toMatch(/not sign-in history, which is never backed up/);
    expect(page).not.toMatch(/sign-in history: those are in the logins backup/);
  });
});
