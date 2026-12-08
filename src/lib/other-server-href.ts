import { BASE_PATH } from "./base-path";

// Card #613 slice 2: where another server's Open goes: its own Admin page, at its own address (each server keeps its
// own web address, and /yosched stays fixed). Plain, so client components can import it without the directory.
export function otherServerOpenHref(address: string): string {
  return `${address}${BASE_PATH}/admin`;
}

// Card #613 slice 3c: a switched company's addresses on its new server, built only from stored, checked parts (the
// server's origin from the Other servers list, snapshotted at the freeze, and the slug checked at the switch). No
// part comes from the request but the path after the schedule, so this never leads to another site.

/** The company's schedule list on the new server. */
export function movedCompanyHref(toAddress: string, toCompanySlug: string): string {
  return `${toAddress}${BASE_PATH}/${toCompanySlug}/schedules`;
}

/** The same page on the new server: the schedule keeps its address there (the import keeps each slug); rest is the
 *  path after the schedule with its query ("/" for its home). */
export function movedScheduleHref(toAddress: string, toCompanySlug: string, scheduleSlug: string, rest: string): string {
  const tail = rest.startsWith("/") ? rest : "/";
  return `${toAddress}${BASE_PATH}/${toCompanySlug}/${scheduleSlug}${tail === "/" ? "" : tail}`;
}
