// Card #690: what the first-run setup page says after a logins backup is restored. Pure (a client page uses it).

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** `finished`: the logins backup ended setup (the server had no empty schedule to fill), so no schedule step follows.
 *  `serverFile` (card #753 E1): it was a server backup; E2: its companies and schedules were restored in the same step. */
export function firstRunLoginsText(counts: Record<string, number> | undefined, finished = false, serverFile = false): string {
  const c = counts ?? {};
  const parts = [`${n(c.logins)} logins restored`];
  if (n(c.renamed)) parts.push(`${c.renamed} company or schedule names and addresses brought back`);
  if (n(c.keptAddresses)) parts.push(`${c.keptAddresses} kept ${c.keptAddresses === 1 ? "its" : "their"} current address (another one uses the saved one here)`);
  if (n(c.skippedAddresses)) parts.push(`${c.skippedAddresses} old addresses used here by another company or schedule skipped`);
  if (n(c.skippedEntities)) parts.push(`${c.skippedEntities} companies or schedules this server doesn't have skipped (after setup, a server administrator can rebuild them on this server's page under Admin › Servers)`);
  // Card #719 slice 2b: the tombstones (erased companies and schedules) whose addresses stay reserved.
  if (n(c.reserved)) parts.push(`${c.reserved === 1 ? "1 erased company's or schedule's addresses stay" : `${c.reserved} erased companies' or schedules' addresses stay`} reserved`);
  if (n(c.erasedEntities)) parts.push(`${c.erasedEntities} ${c.erasedEntities === 1 ? "company or schedule was" : "companies or schedules were"} erased on this server and left as ${c.erasedEntities === 1 ? "it is" : "they are"}`);
  if (n(c.erasedInFileKeptHere)) parts.push(`${c.erasedInFileKeptHere} erased in the backup but still here ${c.erasedInFileKeptHere === 1 ? "was" : "were"} kept`);
  // Card #753 E1 (review r1): a server file always finishes setup (the server says done).
  // Card #753 E2: and it restored every company and schedule in it, in the same step.
  if (serverFile) return `${parts.join("; ")}. Setup is finished: ${n(c.filled) ? `${c.filled} ${c.filled === 1 ? "schedule" : "schedules"}` : "every schedule"} in the file restored${n(c.made) ? ` (${c.made} made again with their own addresses)` : ""}. Sign in.`;
  if (finished) return `${parts.join("; ")}. Setup is finished.`;
  return `${parts.join("; ")}. Now choose the schedule's backup file. The setup code stays the same.`;
}
