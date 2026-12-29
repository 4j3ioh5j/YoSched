"use client";
import { shareGroupIds } from "@/lib/shift-share-link";

// Card #1261 (the owner): how a shift is shared out by FTE. The wording always uses the shifts' current codes.

type ShareShift = { id: string; code: string; shareWithShiftId?: string | null };

const selectClass = "bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm disabled:opacity-50 w-48";
const codeOf = (id: string, shifts: readonly ShareShift[]) => shifts.find((s) => s.id === id)?.code ?? "";
const groupCodes = (shiftId: string, shifts: readonly ShareShift[]) => shareGroupIds(shiftId, shifts).map((id) => codeOf(id, shifts));

/** What a paired weekend adds to the share, naming the shift it is counted together with when there is one. */
export function pairedWeekendText(shiftId: string, shifts: readonly ShareShift[]): string {
  const base = "When one person works both weekend days, this is how much it adds to their fair share";
  const linked = groupCodes(shiftId, shifts);
  return linked.length > 0
    ? `${base}. \u201cOne shift\u201d means a ${codeOf(shiftId, shifts)} weekend counts the same as one ${linked.join(" or one ")}.`
    : `${base} of this shift.`;
}

export function ShareWithField({ shiftId, shifts, disabled, onChange }: {
  shiftId: string;
  shifts: readonly ShareShift[];
  disabled: boolean;
  onChange: (id: string | null) => void;
}) {
  const mine = shifts.find((s) => s.id === shiftId)?.shareWithShiftId ?? null;
  const gone = mine !== null && !shifts.some((s) => s.id === mine);
  const group = groupCodes(shiftId, shifts);
  const setElsewhere = shifts.filter((s) => s.id !== shiftId && s.shareWithShiftId === shiftId).map((s) => s.code);
  return (
    <div className="flex flex-col gap-1">
      <select disabled={disabled} aria-label="Count together with" value={mine ?? ""} onChange={(e) => onChange(e.target.value || null)} className={selectClass}>
        <option value="">Nothing</option>
        {gone && <option value={mine}>A deleted shift</option>}
        {shifts.filter((s) => s.id !== shiftId).map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}
      </select>
      {group.length > 0 && <div className="text-xs text-slate-400">Counted as one load with: {group.join(", ")}</div>}
      {setElsewhere.length > 0 && <div className="text-xs text-slate-400">Linked from: {setElsewhere.join(", ")}</div>}
    </div>
  );
}

export function PairedWeekendCountField({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (n: number) => void }) {
  return (
    <select disabled={disabled} aria-label="Count a paired weekend as" value={value === 2 ? 2 : 1} onChange={(e) => onChange(Number(e.target.value))} className={selectClass}>
      <option value={1}>One shift</option>
      <option value={2}>Two shifts</option>
    </select>
  );
}
