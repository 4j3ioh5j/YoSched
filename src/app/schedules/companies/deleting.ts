import { wallClock, zoneLabel } from "@/lib/time-zone";

// Card #719 slice 2a: the pure pieces of Delete and the Deleted list (shared by the pages and their tests).

/** The final Delete button is enabled only when the name is typed exactly: same letters, same case,
 *  no extra spaces (the server checks the same thing; the typed text is sent as it is). */
export function nameMatches(typed: string, name: string): boolean {
  return name.length > 0 && typed === name;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));

/** "Sat 2026-12-05 22:40 UTC": weekday, date and 24-hour time in `zone`, with the zone's label.
 *  The same text on the server and in the browser (the zone is passed in, never the browser's own). */
export function formatWhen(iso: string, zone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const w = wallClock(d, zone);
  const day = WEEKDAYS[new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay()];
  return `${day} ${w.year}-${pad2(w.month)}-${pad2(w.day)} ${pad2(w.hour)}:${pad2(w.minute)} ${zoneLabel(d, zone)}`;
}

/** A person the delete leaves with no schedule to open; `you` marks the signed-in login. */
export type StrandedPerson = { loginId: string; name: string; email: string | null; you: boolean };
