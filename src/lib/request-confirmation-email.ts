// Best-effort confirmation email to the requester's linked login (moved from the my-requests route,
// card #756). Never throws to its caller's flow on its own: the route catches. No-op unless SMTP is
// configured.
import type { ScheduleRequest } from "@/generated/prisma/client";
import { formatDateTimeZoned, resolveZone } from "@/lib/time-zone";
import { prisma } from "@/lib/prisma";
import { getLogin } from "@/lib/directory/logins";
import { describeRequest } from "@/lib/schedule-requests";
import { isEmailConfigured, buildConfirmationEmail, sendSmtpMail, type EmailConfig } from "@/lib/email";
import { formatDate, type DateFormatKey } from "@/lib/date-format";

export async function sendConfirmationEmail(created: ScheduleRequest, userId: string): Promise<void> {
  const row = await prisma.emailSettings.findUnique({ where: { id: "default" } });
  const config: EmailConfig = {
    enabled: row?.enabled ?? false,
    host: row?.host ?? null,
    port: row?.port ?? 587,
    secure: row?.secure ?? false,
    username: row?.username ?? null,
    password: row?.password ?? null,
    fromAddress: row?.fromAddress ?? null,
  };
  if (!isEmailConfigured(config)) return;

  const ids = [...created.shiftTypeIds, created.leaveShiftTypeId].filter((x): x is string => !!x);
  const [user, staff, prefs, shifts] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { loginId: true, name: true } }),
    prisma.staff.findUnique({ where: { id: created.staffId }, select: { name: true } }),
    prisma.schedulingPreferences.findFirst({ select: { dateFormat: true, timeZone: true } }),
    ids.length ? prisma.shiftType.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } }) : Promise.resolve([]),
  ]);
  // Card #756: the address is the login's (the directory); a schedule's users row holds none.
  const email = user?.loginId ? (await getLogin(user.loginId))?.email : null;
  if (!user || !email) return;

  const codeMap = new Map(shifts.map((s) => [s.id, s.code]));
  const df = (prefs?.dateFormat ?? "MMMM D, YYYY") as DateFormatKey;
  const onDay = (d: Date) => formatDate(new Date(d.toISOString().slice(0, 10) + "T12:00:00"), df);
  const startStr = onDay(created.startDate);
  const endStr = onDay(created.endDate);
  const ra = created.receivedAt;
  // Card #320: date and time in the Settings zone, with its label (the server's own clock is UTC).
  const submitted = formatDateTimeZoned(ra, resolveZone(prefs?.timeZone), df);

  const { subject, text } = buildConfirmationEmail({
    staffName: staff?.name ?? user.name ?? "there",
    requestDescription: describeRequest(
      { kind: created.kind as never, shiftTypeIds: created.shiftTypeIds, leaveShiftTypeId: created.leaveShiftTypeId, strength: created.strength as never },
      (id) => codeMap.get(id) ?? id
    ),
    dateRange: startStr === endStr ? startStr : `${startStr} – ${endStr}`,
    flexible: created.strength === "soft",
    submitted,
    reference: created.id,
  });
  await sendSmtpMail(config, { to: email, subject, text });
}
