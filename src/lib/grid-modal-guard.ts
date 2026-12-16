// Card #299: one predicate for "a modal sits over the schedule grid". Every grid
// keyboard and clipboard handler checks it, so a new modal is added in one place.
// Card #611: the Merge with a file dialog is one of them.
// Card #623: so is the open Import/Export menu (a key typed with it open must not edit a cell).
// Card #648: so is the file-change (conflict) panel.
// Card #841: so is YoSched's own confirmation (file changes that break rules).
// Card #993 P3c-2: so is the Pairings list opened from the FM bar.
// Card #993 P5-2: so is the merge history opened from the FM bar's More menu.
export type GridModals = { showVersions: boolean; showAlerts: boolean; showHelp: boolean; showExport: boolean; showMerge: boolean; showIoMenu: boolean; showFilePanel: boolean; showConfirm: boolean; showPairings: boolean; showMergeHistory: boolean };

export function gridModalOpen(m: GridModals): boolean {
  return m.showVersions || m.showAlerts || m.showHelp || m.showExport || m.showMerge || m.showIoMenu || m.showFilePanel || m.showConfirm || m.showPairings || m.showMergeHistory;
}
