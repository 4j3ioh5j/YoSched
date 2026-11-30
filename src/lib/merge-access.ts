/** Card #611: "who may merge" for the routes that take no upload (history and Undo). */
import { getSession } from "./auth-guard";
import { prisma } from "./prisma";
import { mayMerge, mergeSettingsFromRow, type MergeSettings } from "./merge-settings";
import { bad } from "./merge-form";

export async function mergeAccess(): Promise<
  { ok: true; settings: MergeSettings; userId: string; userName: string; permissions: string[]; staffId: string | null } | { ok: false; response: Response }
> {
  const s = await getSession();
  if (s.error) return { ok: false, response: s.error };
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  const permissions = s.permissions ?? [];
  if (!mayMerge(permissions, settings)) return { ok: false, response: bad("You don't have permission to merge the schedule with a file.", 403) };
  const user = (s.session as { user?: { name?: string | null; email?: string | null } } | null)?.user;
  return { ok: true, settings, userId: s.userId as string, userName: (user?.name || user?.email || "A user").slice(0, 120), permissions, staffId: (s.staffId ?? null) as string | null };
}
