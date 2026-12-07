import { prisma } from "@/lib/prisma";
import { dirPrisma } from "@/lib/directory/client";
import { freshReadySchedules } from "@/lib/directory/schedules";
import { runInSchedule } from "@/lib/schedule-context";
import { adminHref } from "@/app/admin/admin-path";
import { serverLockKey } from "./schedule-keys";

// Card #796 S5b: what the Admin home says about automatic backups.
// - waitingForServerKey: no checked server key, so no automatic backup at any level can be locked or made.
// - off: the schedules whose automatic backup is off with nobody's choice recorded (switched off before the record of
//   who chose existed). They stay off until someone chooses; a server administrator turns each on from the list.

export type AutoOffSchedule = { id: string; name: string; companyName: string; href: string };
export type AutoNotices = { waitingForServerKey: boolean; off: AutoOffSchedule[] };

export async function autoBackupNotices(): Promise<AutoNotices> {
  const waitingForServerKey = !(await serverLockKey());
  const schedules = (await freshReadySchedules()).filter((s) => !s.deleted);
  const offIds = new Set<string>();
  for (const s of schedules) {
    // Read only: each schedule's own settings row (no row = on, never chosen).
    const r = await runInSchedule(s, () => prisma.backupSettings.findUnique({ where: { id: "default" }, select: { autoEnabled: true, autoChosenAt: true } }));
    if (r && !r.autoEnabled && !r.autoChosenAt) offIds.add(s.id);
  }
  const off = schedules.filter((s) => offIds.has(s.id));
  const companies = off.length
    ? await dirPrisma().company.findMany({ where: { id: { in: [...new Set(off.map((s) => s.companyId))] } }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(companies.map((c) => [c.id, c.name]));
  return {
    waitingForServerKey,
    off: off
      .map((s) => ({ id: s.id, name: s.name, companyName: nameOf.get(s.companyId) ?? s.companySlug, href: adminHref(s.companySlug, s.slug) }))
      .sort((a, b) => a.companyName.localeCompare(b.companyName) || a.name.localeCompare(b.name)),
  };
}
