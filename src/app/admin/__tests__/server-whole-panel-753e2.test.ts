import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #753 slice E2: the panel's new parts say what they did, and the server's safety copies are listed and put
// back through their own route (PLAN, UI).

const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the server backup panel, slice E2", () => {
  it("says what the whole server, fill and move did", async () => {
    const { serverRestoreText } = await import("@/app/admin/server/logins-backup-panel");
    const whole = serverRestoreText({ part: "server", safetyFile: "pre-restore-x.yosched-backup", replaced: ["a", "b"], made: ["b"],
      movedToDeleted: { companies: ["cz"], schedules: ["z1"] }, leftOut: [{ name: "B", reason: "it was erased on this server" }] });
    expect(whole).toMatch(/2 schedules \(1 of them made again\)/);
    expect(whole).toMatch(/moved to Deleted: 1 companies, 1 schedules/);
    expect(whole).toMatch(/B \(it was erased on this server\)/);
    expect(whole).toMatch(/pre-restore-x\.yosched-backup/);
    expect(serverRestoreText({ part: "fill", filled: ["a"], skipped: [{ name: "B", reason: "it has data here" }] })).toMatch(/Filled 1 schedules.*B \(it has data here\)/);
    expect(serverRestoreText({ part: "move", slug: "co-x-moved", schedules: [{}, {}], notLinked: [], reAdded: [{}] })).toMatch(/"co-x-moved" with 2 schedules; 1 people added.*switched off/);
  });

  it("lists the safety copies and puts one back through the safety route; a stopped run's copy is listed", () => {
    const panel = src("app/admin/server/logins-backup-panel.tsx");
    expect(panel).toMatch(/fetch\("\/api\/server\/backup\/safety"\)/);
    expect(panel).toMatch(/fetch\("\/api\/server\/backup\/safety", \{ method: "POST"/);
    expect(panel).toMatch(/body\?\.safetyFile\) void loadCopies\(\)/);
  });
});
