import { describe, it, expect } from "vitest";

// Card #790: "Restore this company" says when the file's old sign-in rules were left alone (only a Server Admin's
// restore applies them), in the same words as the schedule restore and Settings.

describe("the company restore panel, card #790", () => {
  it("adds the sign-in notice after a restore that left an old file's rules alone, and not otherwise", async () => {
    const { companyRestoreDoneText } = await import("@/app/admin/[company]/restore-company");
    const { SIGN_IN_RULES_SKIPPED } = await import("@/lib/backup/reminder");
    const skipped = companyRestoreDoneText("Company F", { safetyFile: "company-safety-a.yosched-backup", signInRulesSkipped: true });
    expect(skipped.join(" ")).toMatch(/Company F was restored\./);
    expect(skipped.join(" ")).toMatch(/"company-safety-a\.yosched-backup"/);
    expect(skipped.join(" ")).toMatch(/sign in again/);
    expect(skipped).toContain(SIGN_IN_RULES_SKIPPED);
    expect(companyRestoreDoneText("Company F", { safetyFile: "x.yosched-backup", signInRulesSkipped: false })).not.toContain(SIGN_IN_RULES_SKIPPED);
  });
});
