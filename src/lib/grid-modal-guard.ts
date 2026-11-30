// Card #299: one predicate for "a modal sits over the schedule grid". Every grid
// keyboard and clipboard handler checks it, so a new modal is added in one place.
// Card #611: the Merge with a file dialog is one of them.
export type GridModals = { showVersions: boolean; showAlerts: boolean; showHelp: boolean; showExport: boolean; showMerge: boolean };

export function gridModalOpen(m: GridModals): boolean {
  return m.showVersions || m.showAlerts || m.showHelp || m.showExport || m.showMerge;
}
