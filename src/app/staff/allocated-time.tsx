"use client";

// Card #1327: "Allocated time" in the staff editor: fixed parts of a person's FTE set aside for work shifts. Two linked
// boxes per shift: a percentage of THEIR FTE (what is stored) and of a 1.0 FTE (always worked out from it).
import { useEffect, useState } from "react";
import { DecimalField } from "@/components/decimal-field";
import { buttonClass } from "@/components/ui/button";
import { allocatedPart, ofFullFte, ofOwnFte, whyNotCounted, type AllocationRow, type AllocationShift } from "@/lib/allocation";
import type { WorkedShare } from "@/lib/worked-share";

export type AllocatedShift = AllocationShift & { color: string; name: string };
/** What the roster line and the staff list need of a person; `fte` null = their type has no FTE %. */
export type AllocatedPerson = { id: string; fte: number | null; allocations: readonly AllocationRow[] };

const two = (n: number) => n.toFixed(2);
const pct = (n: number) => `${Math.round(n * 100) / 100}%`;
const pct1 = (n: number) => `${(Math.round(n * 1000) / 10).toFixed(1)}%`;

/** Why the list can't be saved yet, or null. The server checks the same and more. */
export function draftProblem(rows: readonly AllocationRow[], shifts: readonly AllocationShift[]): string | null {
  const blank = rows.find((r) => !(r.percent > 0));
  if (blank) return `Enter a percentage for ${shifts.find((s) => s.id === blank.shiftTypeId)?.code ?? "the new shift"}, or remove it.`;
  const sum = rows.reduce((n, r) => n + r.percent, 0);
  return sum > 100.001 ? `These add up to ${pct(sum)} of their FTE. The most is 100%.` : null;
}

/** Total, allocated and unallocated FTE of a person, or null when their type has no FTE %. */
export function fteSplit(p: AllocatedPerson, shifts: readonly AllocationShift[]): { total: number; allocated: number; unallocated: number } | null {
  if (p.fte === null) return null;
  const allocated = p.fte * allocatedPart(p.allocations, p.fte, shifts);
  return { total: p.fte, allocated, unallocated: p.fte - allocated };
}

/** The staff list's bar: each counted allocation, then what is left. */
export function FteSplitBar({ person, shifts }: { person: AllocatedPerson; shifts: readonly AllocatedShift[] }) {
  if (person.fte === null) return <span className="text-xs text-slate-600">—</span>;
  const counted = person.allocations.filter((r) => whyNotCounted(r.shiftTypeId, shifts) === null);
  const left = Math.max(0, 100 - counted.reduce((n, r) => n + r.percent, 0));
  const text = [...counted.map((r) => `${pct(r.percent)} ${shifts.find((s) => s.id === r.shiftTypeId)?.code}`), `${pct(left)} unallocated`].join(" · ");
  return (
    <div title={text}>
      <div className="flex h-2 w-full overflow-hidden rounded bg-slate-700">
        {counted.map((r) => <span key={r.shiftTypeId} style={{ width: `${r.percent}%`, backgroundColor: shifts.find((s) => s.id === r.shiftTypeId)?.color }} />)}
        <span className="bg-slate-500" style={{ width: `${left}%` }} />
      </div>
      {counted.length > 0 && <div className="mt-0.5 text-[10px] text-slate-500">{text}</div>}
    </div>
  );
}

const WHY = { gone: "This shift no longer exists.", "not-work": "Not counted: not a work shift.", distributed: "Not counted: this shift is distributed by unallocated FTE." } as const;
const boxClass = "w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm font-mono disabled:opacity-50";

export function AllocatedTime({ person, typeName, rows, onChange, shifts, roster, canSeeWorked }: {
  person: AllocatedPerson;
  typeName: string;
  rows: readonly AllocationRow[];
  onChange: (rows: AllocationRow[]) => void;
  shifts: readonly AllocatedShift[];
  /** Active auto-scheduled people, this one included when they are one of them. */
  roster: readonly AllocatedPerson[];
  canSeeWorked: boolean;
}) {
  const [showWorked, setShowWorked] = useState(false);
  const worked = useWorked(person.id, showWorked);
  const { fte } = person;
  if (fte === null) {
    return (
      <div className="py-2.5">
        <div className="text-sm text-slate-200">Allocated time</div>
        <div className="text-xs text-slate-500 mt-0.5">{typeName} staff have no FTE, so there is nothing to allocate.</div>
      </div>
    );
  }
  const free = shifts.filter((s) => whyNotCounted(s.id, shifts) === null && !rows.some((r) => r.shiftTypeId === s.id));
  const split = fteSplit({ ...person, allocations: rows }, shifts)!;
  const problem = draftProblem(rows, shifts);
  const all = roster.map((p) => fteSplit(p.id === person.id ? { ...p, fte, allocations: rows } : p, shifts)).filter((s) => s !== null);
  const sum = (f: (s: { total: number; unallocated: number }) => number) => all.reduce((n, s) => n + f(s), 0);
  const inRoster = roster.some((p) => p.id === person.id);
  const set = (id: string, percent: number) => onChange(rows.map((r) => (r.shiftTypeId === id ? { ...r, percent } : r)));
  const share = (id: string) => (worked.data && worked.data.days > 0 ? (worked.data.byShift.find((b) => b.shiftTypeId === id)?.days ?? 0) / worked.data.days : null);
  const others = worked.data?.byShift.filter((b) => !rows.some((r) => r.shiftTypeId === b.shiftTypeId)) ?? [];

  return (
    <div className="py-2.5">
      <div className="text-sm text-slate-200">Allocated time</div>
      <div className="text-xs text-slate-500 mt-0.5">A fixed part of their FTE set aside for a work shift. Type in either box; the other one follows.</div>
      <table className="mt-2 w-full text-xs">
        <thead>
          <tr className="text-left text-slate-500">
            <th className="font-normal py-1">Shift</th>
            <th className="font-normal py-1">% of their FTE</th>
            <th className="font-normal py-1">% of a 1.0 FTE</th>
            {showWorked && <th className="font-normal py-1">Worked, last 12 months</th>}
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const st = shifts.find((s) => s.id === r.shiftTypeId);
            const why = whyNotCounted(r.shiftTypeId, shifts);
            const code = st?.code ?? "?";
            const w = share(r.shiftTypeId);
            return (
              <tr key={r.shiftTypeId} className="align-top">
                <td className="py-1 font-bold" style={{ color: st?.color }} title={st?.name}>{code}</td>
                <td className="py-1">
                  <DecimalField aria-label={`${code}: % of their FTE`} disabled={why !== null} min={0} max={100} decimals={2} className={boxClass}
                    value={r.percent > 0 ? Math.round(r.percent * 100) / 100 : null} onValueChange={(v) => set(r.shiftTypeId, v ?? 0)} />
                  {why && <div className="mt-0.5 text-amber-400">{WHY[why]}</div>}
                </td>
                <td className="py-1">
                  <DecimalField aria-label={`${code}: % of a 1.0 FTE`} disabled={why !== null || !(fte > 0)} min={0} max={ofFullFte(100, fte)} decimals={2} className={boxClass}
                    value={r.percent > 0 && fte > 0 ? ofFullFte(r.percent, fte) : null} onValueChange={(v) => set(r.shiftTypeId, v === null ? 0 : ofOwnFte(v, fte) ?? 0)} />
                </td>
                {showWorked && <td className="py-1.5 font-mono text-slate-400">{w === null ? "—" : `${Math.round(w * 100)}%`}</td>}
                <td className="py-1 text-right">
                  <button type="button" onClick={() => onChange(rows.filter((x) => x.shiftTypeId !== r.shiftTypeId))} className={buttonClass("danger", "small")} aria-label={`Remove ${code} from allocated time`} title="Remove">✕</button>
                </td>
              </tr>
            );
          })}
          <tr className="text-slate-400">
            <td className="py-1">Unallocated</td>
            <td className="py-1 font-mono">{fte > 0 ? pct((split.unallocated / fte) * 100) : "—"}</td>
            <td className="py-1 font-mono">{pct(split.unallocated * 100)}</td>
            {showWorked && <td />}
            <td />
          </tr>
        </tbody>
      </table>
      {free.length > 0 && (
        <select aria-label="Add a shift to allocated time" value="" onChange={(e) => { if (e.target.value) onChange([...rows, { shiftTypeId: e.target.value, percent: 0 }]); }}
          className="mt-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300">
          <option value="">+ Add a shift</option>
          {free.map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}
        </select>
      )}
      {problem && <div role="alert" className="mt-1.5 text-xs text-red-400">{problem}</div>}
      <div className="mt-1.5 text-xs text-slate-400">Total {two(split.total)} FTE · allocated {two(split.allocated)} · unallocated {two(split.unallocated)}</div>
      {inRoster && sum((s) => s.unallocated) > 0 && (
        <div className="text-xs text-slate-500">
          {pct1(split.unallocated / sum((s) => s.unallocated))} of all auto-scheduled staff&rsquo;s unallocated time ({pct1(split.total / sum((s) => s.total))} of their total FTE)
        </div>
      )}
      {canSeeWorked && (
        <label className="mt-2 flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" checked={showWorked} onChange={(e) => setShowWorked(e.target.checked)} className="rounded border-slate-600 w-4 h-4" />
          Show what they actually worked
        </label>
      )}
      {showWorked && (
        <div className="mt-1 text-xs text-slate-500">
          {worked.failed ? "This could not be loaded. Uncheck the box and check it again."
            : !worked.data ? "Loading…"
            : worked.data.days === 0 ? "No worked days in the last 12 months."
            : `${worked.data.days} worked days.${others.length > 0 ? ` Not listed above: ${others.map((b) => `${shifts.find((s) => s.id === b.shiftTypeId)?.code ?? "?"} ${Math.round((b.days / worked.data!.days) * 100)}%`).join(", ")}.` : ""}`}
        </div>
      )}
    </div>
  );
}

type Worked = { id: string; data: WorkedShare | null; failed: boolean };

/** Loads only while asked for, and an answer is kept only for the person it was asked for. */
function useWorked(staffId: string, on: boolean): { data: WorkedShare | null; failed: boolean } {
  const [got, setGot] = useState<Worked | null>(null);
  useEffect(() => {
    if (!on) return;
    let asked = true;
    loadWorked(staffId).then((r) => { if (asked) setGot({ id: staffId, ...r }); });
    return () => { asked = false; setGot(null); };
  }, [staffId, on]);
  return got?.id === staffId ? got : { data: null, failed: false };
}

async function loadWorked(staffId: string): Promise<{ data: WorkedShare | null; failed: boolean }> {
  const res = await fetch(`/api/staff/worked?id=${encodeURIComponent(staffId)}`).catch(() => null);
  const data = res?.ok ? await res.json().catch(() => null) as WorkedShare | null : null;
  return data && Array.isArray(data.byShift) ? { data, failed: false } : { data: null, failed: true };
}
