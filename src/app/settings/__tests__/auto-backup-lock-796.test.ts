// Card #796 S2: a schedule's Automatic backups section says which keys lock its files (the server's, and the
// company's once it has one) and no longer offers to make a key of the schedule's own. The server's section
// (Admin › Server) keeps its key controls.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { lockSentence } from "../auto-backup-section";

const server = { keyId: "5555555555555555", createdAt: "2026-11-17T01:00:00.000Z" };
const company = { keyId: "cccccccccccccccc", createdAt: "2026-12-01T01:00:00.000Z" };

describe("which keys lock a schedule's automatic backups", () => {
  it("names the server's key, and the company's when there is one", () => {
    expect(lockSentence({ server, company: null }, "UTC")).toBe("Locked with the server's key (made Nov 17, 2026). Its key file opens them.");
    expect(lockSentence({ server, company }, "UTC")).toBe("Locked with the server's key (made Nov 17, 2026) and the company's key (made Dec 1, 2026). Either key file opens them.");
  });
  it("says what it waits for with no server key", () => {
    expect(lockSentence({ server: null, company: null }, "UTC")).toMatch(/^No automatic backup can be made until a server administrator makes the server's key in Admin › Server\.$/);
  });
  it("the key controls show only where the view has no lockedTo (the server's own section)", () => {
    const src = readFileSync(path.join(__dirname, "../auto-backup-section.tsx"), "utf8");
    expect(src).toMatch(/\{!view\.lockedTo && \(\s*<div className="space-y-2">\s*<h5[^>]*>\{view\.key \? "Make a new key"/);
    expect(src).toMatch(/\{!view\.lockedTo && view\.pendingKey && \(/);
    expect(src).toMatch(/const canEnable = !!view\.lockedTo \|\| !!view\.key\?\.verifiedAt;/);
  });
});

// Card #796 S5 (decision #116): only a server administrator switches a schedule's automatic backups off.
describe("the Switch off control", () => {
  it("shows for a server administrator, and for the server's own section (no canSwitchOff); others are told who can", async () => {
    const { offControl, OFF_SERVER_ADMIN_ONLY } = await import("../auto-backup-section");
    expect(offControl({ enabled: true, canSwitchOff: true })).toBe("switch-off");
    expect(offControl({ enabled: true })).toBe("switch-off");
    expect(offControl({ enabled: true, canSwitchOff: false })).toBe("server-admin-only");
    expect(offControl({ enabled: false, canSwitchOff: false })).toBeNull();
    expect(OFF_SERVER_ADMIN_ONLY).toBe("Only a server administrator can switch them off.");
    const src = readFileSync(path.join(__dirname, "../auto-backup-section.tsx"), "utf8");
    expect(src).toMatch(/offControl\(view\) === "switch-off"\s*\? <button[^>]*onClick=\{\(\) => put\(\{ enabled: false \}, "toggle"\)\}>Switch off<\/button>\s*: <p[^>]*data-off-server-admin-only>\{OFF_SERVER_ADMIN_ONLY\}<\/p>/);
  });
});

// Card #796 S5b (review #5328): a schedule nobody set a time for says it runs at the server's time.
describe("the daily time sentence", () => {
  it("says whose time it is when the schedule has none of its own", async () => {
    const { dailyAtSentence } = await import("../auto-backup-section");
    expect(dailyAtSentence({ enabled: true, autoTime: "13:45" }, "UTC")).toBe(", every day at 13:45 UTC.");
    expect(dailyAtSentence({ enabled: true, autoTime: "13:45", timeFromServer: true }, "UTC"))
      .toBe(", every day at 13:45 UTC, the server's backup time (a time saved here becomes this schedule's own).");
    expect(dailyAtSentence({ enabled: false, autoTime: "13:45", timeFromServer: true }, "UTC")).toBe(".");
    const src = readFileSync(path.join(__dirname, "../auto-backup-section.tsx"), "utf8");
    expect(src).toContain("{dailyAtSentence(view, zoneLabel(new Date(), view.zone))}");
  });
});
