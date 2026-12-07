import { describe, it, expect } from "vitest";
import { validateCompanyBackupPart } from "@/lib/backup/company-backup-part";
import { BackupFileError } from "@/lib/backup/format";

// Card #796 S1: the server's backup (directory format 9) carries each company's backup key (public half) and
// automatic backup settings. The validator takes exactly that shape, only for companies the file lists.

const key = { companyId: "cx", publicKey: "MCowBQYDK2VuAyEA", keyId: "0123456789abcdef", keyCreatedAt: "2026-12-01T01:00:00.000Z", verifiedAt: "2026-12-02T01:00:00.000Z" };
const set = { companyId: "cx", autoEnabled: false, autoChosenAt: "2026-12-03T01:00:00.000Z", autoTime: "03:30", timeZone: "America/Chicago", keepDaily: 5, keepWeekly: 2, keepMonthly: 6 };
const file = (companyBackup: unknown, format = 9) => ({ format, companyBackup, directory: { companies: [{ id: "cx" }, { id: "cy" }] } });
const ok = (f: unknown) => () => validateCompanyBackupPart(f as never);

describe("the company backup part (card #796)", () => {
  it("takes a good part, and an empty one", () => {
    expect(ok(file({ keys: [key], settings: [set, { ...set, companyId: "cy", autoChosenAt: null, autoTime: null, timeZone: null }] }))).not.toThrow();
    expect(ok(file({ keys: [], settings: [] }))).not.toThrow();
  });

  it("format 9 must carry it; older formats must not", () => {
    expect(ok({ format: 9, directory: { companies: [] } })).toThrow(BackupFileError);
    expect(ok(file({ keys: [], settings: [] }, 8))).toThrow(BackupFileError);
    expect(ok({ format: 8, directory: { companies: [] } })).not.toThrow();
  });

  it("refuses a damaged key row", () => {
    for (const bad of [
      { ...key, companyId: "zz" }, // a company the file doesn't list
      { ...key, keyId: "nothex" },
      { ...key, publicKey: "" },
      { ...key, keyCreatedAt: "never" },
      { ...key, verifiedAt: 5 },
      { ...key, extra: 1 },
      (({ verifiedAt: _v, ...k }) => k)(key),
    ]) expect(ok(file({ keys: [bad], settings: [] }))).toThrow(BackupFileError);
    expect(ok(file({ keys: [key, key], settings: [] }))).toThrow(BackupFileError);
  });

  it("refuses a damaged settings row", () => {
    for (const bad of [
      { ...set, companyId: "zz" },
      { ...set, autoEnabled: "yes" },
      { ...set, autoChosenAt: "later" },
      { ...set, autoTime: "25:00" },
      { ...set, timeZone: "Mars/Base" },
      { ...set, keepDaily: 0 },
      { ...set, keepWeekly: 521 },
      { ...set, keepMonthly: 1.5 },
      { ...set, extra: 1 },
    ]) expect(ok(file({ keys: [], settings: [bad] }))).toThrow(BackupFileError);
    expect(ok(file({ keys: [], settings: [set, set] }))).toThrow(BackupFileError);
    expect(ok(file({ keys: [] }))).toThrow(BackupFileError);
  });
});
