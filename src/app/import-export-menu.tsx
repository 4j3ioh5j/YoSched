// Card #1030 S1: the items of the Import/Export menu above the schedule, in the owner's order
// Print · Import · Export · Connect (card #623 put them under one menu). No hooks: the grid owns the menu's
// open state, its Escape handling and the dialogs each item opens. Card #1042: Connect… only when the grid passes
// onConnect (the connector on in Settings and the person may import); otherwise it is not in the menu at all.

const ITEM = "flex w-full items-center px-3 py-1.5 text-left text-sm text-slate-300 hover:bg-slate-700 disabled:opacity-50 disabled:hover:bg-transparent transition-colors";

export function ImportExportMenuItems(p: {
  liveMode: boolean;
  canEdit: boolean;
  onPrint: () => void;
  onImport: () => void;
  onExport: () => void;
  onConnect?: () => void;
}) {
  return (
    <>
      <button role="menuitem" onClick={p.onPrint} className={ITEM} title="Print this month">Print</button>
      <button role="menuitem" onClick={p.onImport} disabled={p.liveMode || !p.canEdit} className={ITEM}
        title={p.liveMode ? "Exit Live to import a file" : "Compare the schedule with an Excel or CSV file"}>Import…</button>
      <button role="menuitem" onClick={p.onExport} disabled={p.liveMode} className={ITEM}
        title={p.liveMode ? "Exit Live to export the saved schedule" : "Save this month, a year or a range as Excel or PDF"}>Export…</button>
      {p.onConnect && <button role="menuitem" onClick={p.onConnect} disabled={!p.canEdit} className={ITEM}
        title="Keys that let an Excel macro on your computer send its workbook to this schedule">Connect…</button>}
    </>
  );
}
