import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

// Card #795 (the owner: "make any backup count"): the server download, a company export and a schedule export
// each mark the schedules their file holds, only once the file is made and allowed to leave; a refusal marks
// nothing. And the reminder's days save on a schedule that has no preferences row yet.

const h = vi.hoisted(() => ({
  marks: [] as { scheduleId: string; at: Date }[][],
  serverAdmin: true, adminNow: true, canManage: true,
  companyDeleted: false, scheduleDeleted: false,
  serverFail: null as Error | null, companyFail: null as Error | null, scheduleFail: null as Error | null,
  exportCalledAt: null as Date | null,
  prefsRow: null as { id: string } | null,
  prefWrites: [] as string[],
}));

vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async () => ({ error: null, isServerAdmin: h.serverAdmin, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
  getSession: async (need?: string) => (need && need !== "data:backup"
    ? { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) }
    : { error: null, permissions: ["data:backup"] }),
}));
vi.mock("@/lib/backup/backup-marks", () => ({
  markSchedulesBackedUp: vi.fn(async (m: { scheduleId: string; at: Date }[]) => { h.marks.push(m); return m.length; }),
}));
vi.mock("@/lib/backup/server-backup", () => ({
  ServerBackupChangedError: class extends Error { constructor(m?: string) { super(m); } },
  createServerBackupFile: async () => {
    if (h.serverFail) throw h.serverFail;
    return { bytes: Buffer.from("file"), createdAt: new Date("2026-12-07T01:00:00Z"), scheduleIds: ["sa", "sb"] };
  },
}));
vi.mock("@/lib/directory/delete", () => ({ isServerAdminNow: async () => h.adminNow }));
vi.mock("@/lib/directory/client", () => ({
  dirPrisma: () => ({
    company: { findUnique: async () => ({ status: "active", deletedAt: h.companyDeleted ? new Date() : null }) },
    schedule: { findUnique: async () => ({ companyId: "c1", status: "ready", deletedAt: h.scheduleDeleted ? new Date() : null, company: { deletedAt: null } }) },
  }),
}));
vi.mock("@/lib/directory/company-admin", () => ({ canManageCompany: async () => h.canManage }));
vi.mock("@/lib/directory/company-package", () => ({
  CompanyExportError: class extends Error { constructor(m: string, public status: number) { super(m); } },
  exportCompanyPackage: async () => {
    if (h.companyFail) throw h.companyFail;
    return { bytes: Buffer.from("pkg"), fileName: "c.yosched-backup", startedAt: new Date("2026-12-07T02:00:00Z"), scheduleIds: ["sa", "sc"] };
  },
}));
vi.mock("@/lib/directory/copy-schedule", () => ({ CopyNotAllowedError: class extends Error { constructor(m?: string) { super(m); } }, CopySourceVersionError: class extends Error {} }));
vi.mock("@/lib/directory/schedule-package", () => ({
  PackageSourceError: class extends Error {},
  exportPackage: async () => {
    h.exportCalledAt = new Date();
    await new Promise((r) => setTimeout(r, 5));
    if (h.scheduleFail) throw h.scheduleFail;
    return { bytes: Buffer.from("pkg"), fileName: "s.yosched-backup" };
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    schedulingPreferences: {
      findFirst: async () => h.prefsRow,
      update: async (a: { where: { id: string }; data: { backupReminderDays: number } }) => { h.prefWrites.push(`update ${a.where.id} ${a.data.backupReminderDays}`); },
      upsert: async (a: { where: { id: string }; create: { backupReminderDays: number } }) => { h.prefWrites.push(`upsert ${a.where.id} ${a.create.backupReminderDays}`); },
    },
  },
}));
vi.mock("@/lib/backup/auto-service", () => ({ currentAutoHealth: async () => null }));
vi.mock("@/lib/backup/service", () => ({ lastBackupAt: async () => null }));

import { POST as serverDownload } from "../directory/route";
import { POST as companyExport } from "../../dir/companies/export/route";
import { POST as scheduleExport } from "../../dir/schedules/export/route";
import { PUT as saveDays } from "../status/route";

const PASS = "a passphrase long enough";
const post = (body: Record<string, unknown>) => new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const put = (body: Record<string, unknown>) => new Request("http://x/api/backup/status", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  Object.assign(h, {
    marks: [], serverAdmin: true, adminNow: true, canManage: true, companyDeleted: false, scheduleDeleted: false,
    serverFail: null, companyFail: null, scheduleFail: null, exportCalledAt: null, prefsRow: null, prefWrites: [],
  });
});

describe("the server download", () => {
  it("marks every schedule the file holds, at the file's time", async () => {
    const res = await serverDownload(post({ passphrase: PASS }));
    expect(res.status).toBe(200);
    expect(h.marks).toEqual([[{ scheduleId: "sa", at: new Date("2026-12-07T01:00:00Z") }, { scheduleId: "sb", at: new Date("2026-12-07T01:00:00Z") }]]);
  });

  it("marks nothing when it refuses", async () => {
    h.serverAdmin = false;
    expect((await serverDownload(post({ passphrase: PASS }))).status).toBe(403);
    h.serverAdmin = true;
    expect((await serverDownload(post({ passphrase: "short" }))).status).toBe(400);
    h.adminNow = false; // demoted while the file was made: nothing is sent
    expect((await serverDownload(post({ passphrase: PASS }))).status).toBe(403);
    h.adminNow = true;
    const { ServerBackupChangedError } = await import("@/lib/backup/server-backup");
    h.serverFail = new ServerBackupChangedError();
    expect((await serverDownload(post({ passphrase: PASS }))).status).toBe(503);
    const { BackupFileError } = await import("@/lib/backup/format");
    h.serverFail = new BackupFileError("The server backup is too large");
    expect((await serverDownload(post({ passphrase: PASS }))).status).toBeGreaterThanOrEqual(400);
    expect(h.marks).toEqual([]);
  });
});

describe("the company export", () => {
  it("marks every schedule the package holds, at the time taken before the first snapshot", async () => {
    const res = await companyExport(post({ companyId: "c1", passphrase: PASS }));
    expect(res.status).toBe(200);
    expect(h.marks).toEqual([[{ scheduleId: "sa", at: new Date("2026-12-07T02:00:00Z") }, { scheduleId: "sc", at: new Date("2026-12-07T02:00:00Z") }]]);
  });

  it("marks nothing when it refuses", async () => {
    h.canManage = false;
    expect((await companyExport(post({ companyId: "c1", passphrase: PASS }))).status).toBe(403);
    h.canManage = true;
    expect((await companyExport(post({ companyId: "c1", passphrase: "short" }))).status).toBe(400);
    h.companyDeleted = true;
    expect((await companyExport(post({ companyId: "c1", passphrase: PASS }))).status).toBe(410);
    h.companyDeleted = false;
    const { CompanyExportError } = await import("@/lib/directory/company-package");
    h.companyFail = new CompanyExportError("too large", 422);
    expect((await companyExport(post({ companyId: "c1", passphrase: PASS }))).status).toBe(422);
    h.companyFail = new CompanyExportError("You can't back up X", 403);
    expect((await companyExport(post({ companyId: "c1", passphrase: PASS }))).status).toBe(403);
    expect(h.marks).toEqual([]);
  });
});

describe("the schedule export", () => {
  it("marks that schedule, at a time taken before its snapshot", async () => {
    const res = await scheduleExport(post({ scheduleId: "sa", passphrase: PASS }));
    expect(res.status).toBe(200);
    expect(h.marks).toHaveLength(1);
    expect(h.marks[0]).toHaveLength(1);
    expect(h.marks[0][0].scheduleId).toBe("sa");
    expect(h.marks[0][0].at.getTime()).toBeLessThanOrEqual(h.exportCalledAt!.getTime());
  });

  it("marks nothing when it refuses", async () => {
    h.canManage = false;
    expect((await scheduleExport(post({ scheduleId: "sa", passphrase: PASS }))).status).toBe(403);
    h.canManage = true;
    expect((await scheduleExport(post({ scheduleId: "sa", passphrase: "short" }))).status).toBe(400);
    h.scheduleDeleted = true;
    expect((await scheduleExport(post({ scheduleId: "sa", passphrase: PASS }))).status).toBe(410);
    h.scheduleDeleted = false;
    const { CopyNotAllowedError } = await import("@/lib/directory/copy-schedule");
    h.scheduleFail = new CopyNotAllowedError();
    expect((await scheduleExport(post({ scheduleId: "sa", passphrase: PASS }))).status).toBe(403);
    expect(h.marks).toEqual([]);
  });
});

describe("the reminder's days", () => {
  it("save on a schedule with no preferences row yet (its default row is made)", async () => {
    const res = await saveDays(put({ reminderDays: 10 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reminderDays: 10 });
    expect(h.prefWrites).toEqual(["upsert default 10"]);
  });

  it("update the existing row, whatever its id; it is never replaced", async () => {
    h.prefsRow = { id: "p-old" };
    expect((await saveDays(put({ reminderDays: 3 }))).status).toBe(200);
    expect(h.prefWrites).toEqual(["update p-old 3"]);
  });

  it("refuse a bad number and write nothing", async () => {
    expect((await saveDays(put({ reminderDays: -1 }))).status).toBe(400);
    expect((await saveDays(put({ reminderDays: 1.5 }))).status).toBe(400);
    expect(h.prefWrites).toEqual([]);
  });
});
