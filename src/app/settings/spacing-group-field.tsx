"use client";
import { useState } from "react";
import { MAIN_GROUP_LABEL, SPREAD_GROUP_MAX, spreadGroupKey } from "@/lib/spread-groups";

// Card #854 (the owner): the spacing group of a shift marked "Spread out as much as possible".
// Main, a group already in use, or a new one. The lines under it name the shifts kept apart
// together with this one, and those of other groups (which only keep the gap between groups).

type GroupShift = { id: string; code: string; spreadOverMonth?: boolean; spreadGroup?: string };

/** The groups in use (first spelling, never Main) and who shares or doesn't share this shift's group. */
export function spacingGroupSummary(shiftId: string, shifts: readonly GroupShift[]) {
  const marked = shifts.filter((s) => s.spreadOverMonth || s.id === shiftId);
  const mine = spreadGroupKey(shifts.find((s) => s.id === shiftId)?.spreadGroup);
  const names = new Map<string, string>();
  for (const s of marked) {
    const k = spreadGroupKey(s.spreadGroup);
    if (k !== "" && !names.has(k)) names.set(k, (s.spreadGroup ?? "").trim());
  }
  const others = marked.filter((s) => s.id !== shiftId);
  return {
    key: mine,
    groups: [...names.values()],
    names,
    together: others.filter((s) => spreadGroupKey(s.spreadGroup) === mine).map((s) => s.code),
    apart: others.filter((s) => spreadGroupKey(s.spreadGroup) !== mine).map((s) => s.code),
  };
}

const NEW = "\u0000new";

export function SpacingGroupField({ shiftId, shifts, mixGap, disabled, onChange }: {
  shiftId: string;
  shifts: readonly GroupShift[];
  mixGap: number;
  disabled: boolean;
  onChange: (group: string) => void;
}) {
  const sum = spacingGroupSummary(shiftId, shifts);
  const [typing, setTyping] = useState<string | null>(null);
  const code = shifts.find((s) => s.id === shiftId)?.code ?? "";
  const commit = () => {
    if (typing === null) return;
    const v = typing.trim();
    setTyping(null);
    if (v) onChange(v);
  };
  return (
    <div className="flex flex-col gap-1">
      {typing === null ? (
        <select
          disabled={disabled}
          aria-label="Spacing group"
          value={sum.key}
          onChange={(e) => {
            if (e.target.value === NEW) setTyping("");
            else onChange(e.target.value === "" ? "" : sum.names.get(e.target.value) ?? e.target.value);
          }}
          className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm disabled:opacity-50 w-48"
        >
          <option value="">{MAIN_GROUP_LABEL}</option>
          {[...sum.names].map(([k, name]) => <option key={k} value={k}>{name}</option>)}
          <option value={NEW}>New group…</option>
        </select>
      ) : (
        <input
          autoFocus
          type="text"
          aria-label="New spacing group name"
          maxLength={SPREAD_GROUP_MAX}
          placeholder="Group name"
          value={typing}
          onChange={(e) => setTyping(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commit(); }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setTyping(null); }
          }}
          className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm w-48"
        />
      )}
      <div className="text-xs text-slate-400">
        {sum.together.length > 0
          ? `Kept apart together with: ${sum.together.join(", ")}`
          : `Kept apart from: nothing else (only other ${code})`}
      </div>
      {sum.apart.length > 0 && (
        <div className="text-xs text-slate-400">
          {mixGap > 1
            ? `Kept at least ${mixGap} days from: ${sum.apart.join(", ")}`
            : `Not counted against: ${sum.apart.join(", ")}`}
        </div>
      )}
    </div>
  );
}
