import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { firstRunLoginsText } from "@/lib/backup/first-run-text";

// Card #690 (code review of card #683): after a first-run logins restore, the setup page says what the
// names-and-addresses merge did, above all the companies and schedules it left out.

describe("card #690: the first-run setup page reports what the logins restore skipped", () => {
  it("card #753 C2: setup finished by the logins file (no schedule to fill): no prompt for a schedule's file", () => {
    expect(firstRunLoginsText({ logins: 3 }, true)).toBe("3 logins restored. Setup is finished.");
    expect(firstRunLoginsText({ logins: 1, renamed: 2 }, true)).not.toMatch(/schedule's backup file|setup code/);
  });

  it("card #753 E1: after a server backup's sign-ins, setup is finished and it says where its schedules are restored (review r1: no schedule step)", () => {
    for (const finished of [false, true]) {
      const t = firstRunLoginsText({ logins: 3 }, finished, true);
      expect(t).toMatch(/^3 logins restored\. Setup is finished\. /);
      expect(t).toMatch(/Sign in.*Admin › Server.*rebuild.*the first schedule too/);
      expect(t).not.toMatch(/setup code/);
    }
  });

  it("logins only", () => {
    expect(firstRunLoginsText({ logins: 3 })).toBe("3 logins restored. Now choose the schedule's backup file. The setup code stays the same.");
  });

  it("every count that is not zero, in words", () => {
    const t = firstRunLoginsText({ logins: 2, renamed: 2, keptAddresses: 1, skippedAddresses: 4, skippedEntities: 3 });
    expect(t).toContain("2 logins restored");
    expect(t).toContain("2 company or schedule names and addresses brought back");
    expect(t).toContain("1 kept its current address");
    expect(t).toContain("4 old addresses used here by another company or schedule skipped");
    expect(t).toContain("3 companies or schedules this server doesn't have skipped (after setup, a server administrator can rebuild them on the Server maintenance page under Admin)"); // card #686
    expect(t).not.toContain("not recreated");
    expect(t).toMatch(/Now choose the schedule's backup file\. The setup code stays the same\.$/);
  });

  it("zero counts say nothing", () => {
    expect(firstRunLoginsText({ logins: 1, renamed: 0, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 0 }))
      .toBe(firstRunLoginsText({ logins: 1 }));
  });

  it("the setup page shows this text with the server's counts", () => {
    const src = readFileSync(path.join(process.cwd(), "src/app/setup/restore/page.tsx"), "utf8");
    expect(src).toMatch(/firstRunLoginsText\(/);
  });
});
