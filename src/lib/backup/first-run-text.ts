// Card #690: what the first-run setup page says after a logins backup is restored. Pure (a client page uses it).

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function firstRunLoginsText(counts: Record<string, number> | undefined): string {
  const c = counts ?? {};
  const parts = [`${n(c.logins)} logins restored`];
  if (n(c.renamed)) parts.push(`${c.renamed} company or schedule names and addresses brought back`);
  if (n(c.keptAddresses)) parts.push(`${c.keptAddresses} kept ${c.keptAddresses === 1 ? "its" : "their"} current address (another one uses the saved one here)`);
  if (n(c.skippedAddresses)) parts.push(`${c.skippedAddresses} old addresses used here by another company or schedule skipped`);
  if (n(c.skippedEntities)) parts.push(`${c.skippedEntities} companies or schedules this server doesn't have skipped (after setup, a server administrator can rebuild them under Server tools on the Companies page)`);
  return `${parts.join("; ")}. Now choose the schedule's backup file. The setup code stays the same.`;
}
