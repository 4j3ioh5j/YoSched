/** Card #1094: the spreadsheet connector's five File import settings, removed with it; card #1095 dropped their columns.
 *  Two readers still meet them: a Settings page loaded before the removal sends them (merge-settings.ts drops them), and
 *  a backup made before the drop carries them (backup/tables.ts leaves them out). No imports: the deploy tools read this
 *  before the build. */
export const RETIRED_KEYS: readonly string[] = ["connectorEnabled", "connectorKeyDays", "connectorFileHours", "connectorGetKeyDays", "connectorWritesMinutes"];
