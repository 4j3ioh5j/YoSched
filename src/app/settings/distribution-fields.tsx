"use client";
// Card #1327: "Distribute by" on a shift, each person's share of it, and the rules for every distributed shift.
import { useEffect, useState } from "react";
import { buttonClass } from "@/components/ui/button";
import type { PersonShare } from "@/lib/allocation";
import { DISTRIBUTE_BY, DISTRIBUTION_RULES, shareGroupIds, type DistributeBy, type DistributionRule } from "@/lib/shift-share-link";
import { alsoChanged, answerError, BASIS_LABELS, loadChoice, ruleState, type DistributionShift, type ShiftPatch } from "./distribution-form";

type Loads = {
  shiftId: string;
  /** Every shift as last saved, and the same with the form's changes. */
  saved: readonly DistributionShift[];
  form: readonly DistributionShift[];
  /** What a shift with no choice of its own follows. */
  department: DistributeBy;
};

export function DistributeByField({ shiftId, saved, form, department, disabled, onChange }: Loads & {
  disabled: boolean;
  onChange: (patch: { shareLimit: boolean; distributeBy: string | null }) => void;
}) {
  const shift = form.find((s) => s.id === shiftId);
  const load = loadChoice(shiftId, saved, form, department);
  const linked = shareGroupIds(shiftId, form).map((id) => form.find((s) => s.id === id)!);
  const also = alsoChanged(shiftId, saved, form, department);
  const stored = saved.find((s) => s.id === shiftId)?.distributeBy ?? null;
  return (
    <div className="flex flex-col gap-1">
      <select disabled={disabled} aria-label="Distribute by" value={shift?.shareLimit && load ? load : "none"}
        onChange={(e) => onChange(e.target.value === "none" ? { shareLimit: false, distributeBy: stored } : { shareLimit: true, distributeBy: e.target.value })}
        className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm disabled:opacity-50 w-48">
        {DISTRIBUTE_BY.map((b) => <option key={b} value={b}>{BASIS_LABELS[b]}</option>)}
        <option value="none">No monthly share</option>
      </select>
      {!shift?.shareLimit && load && (
        <div className="text-xs text-slate-400">Counted together with {linked.map((s) => s.code).join(", ")}, distributed by: {BASIS_LABELS[load]}</div>
      )}
      {also.length > 0 && load && <div className="text-xs text-amber-400">Saving also changes {also.join(", ")} to: {BASIS_LABELS[load]}</div>}
    </div>
  );
}

const pct1 = (n: number) => `${(Math.round(n * 1000) / 10).toFixed(1)}%`;

/** Mount it with the shift's id as key: a late answer then belongs to a table that is gone. */
export function EachPersonsShare({ shiftId, saved, form, department }: Loads) {
  const [open, setOpen] = useState(false);
  const [got, setGot] = useState<{ people: PersonShare[] } | { problem: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    let asked = true;
    loadShares(shiftId).then((r) => { if (asked) setGot(r); });
    return () => { asked = false; setGot(null); };
  }, [open, shiftId]);
  const now = loadChoice(shiftId, saved, saved, department), next = loadChoice(shiftId, saved, form, department);
  if (now === null && next === null) return null;
  return (
    <div className="py-3 border-b border-slate-700/50">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={buttonClass("secondary", "small")}>{open ? "▾" : "▸"} See each person&rsquo;s share</button>
      {open && (got === null ? <div className="mt-1 text-xs text-slate-500">Loading…</div>
        : "problem" in got ? <div role="alert" className="mt-1 text-xs text-red-400">{got.problem}</div>
        : <SharesTable people={got.people} now={now} next={next} />)}
    </div>
  );
}

export function SharesTable({ people, now, next }: { people: readonly PersonShare[]; now: DistributeBy | null; next: DistributeBy | null }) {
  if (people.length === 0) return <div className="mt-1 text-xs text-slate-500">Nobody the auto-scheduler may give this shift to.</div>;
  const columns = now === next || now === null || next === null
    ? [{ by: (next ?? now)!, head: next === null ? "Now" : now === null ? "After saving" : "Share" }]
    : [{ by: now, head: "Now" }, { by: next, head: "After saving" }];
  return (
    <>
      <table className="mt-2 w-full text-xs">
        <thead>
          <tr className="text-right text-slate-500 align-bottom">
            <th className="font-normal py-1 text-left">Staff</th>
            <th className="font-normal py-1">Total FTE</th>
            <th className="font-normal py-1">Unallocated FTE</th>
            {columns.map((c) => <th key={c.head} className="font-normal py-1">{c.head}<div className="text-[10px]">{BASIS_LABELS[c.by]}</div></th>)}
          </tr>
        </thead>
        <tbody>
          {people.map((p) => (
            <tr key={p.id} className="text-right font-mono text-slate-300 border-t border-slate-700/50">
              <td className="py-1 text-left font-sans font-semibold">{p.initials}</td>
              <td className="py-1">{p.fte > 0 ? p.fte.toFixed(2) : "—"}</td>
              <td className="py-1">{p.fte > 0 ? p.unallocated.toFixed(2) : "—"}</td>
              {columns.map((c) => <td key={c.head} className="py-1">{pct1(p.share[c.by])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1 text-[11px] text-slate-500">Before leave, requests and each person&rsquo;s own rules.</div>
    </>
  );
}

async function loadShares(shiftId: string): Promise<{ people: PersonShare[] } | { problem: string }> {
  const res = await fetch(`/api/settings/shift-types/shares?id=${encodeURIComponent(shiftId)}`).catch(() => null);
  if (res?.status === 403) return { problem: "Only someone who may see the Staff page can see this." };
  const j = res?.ok ? await res.json().catch(() => null) as { people?: PersonShare[] } | null : null;
  return Array.isArray(j?.people) ? { people: j.people } : { problem: "This could not be loaded. Close it and open it again." };
}

const RULES: Record<DistributionRule, { label: string; text: string }> = {
  shareAllDays: { label: "Share over the whole month", text: "On: shares are worked out over every day of the month, also for someone who can take the shift on only a few weekdays. With no possible day in a month they are owed nothing for it. Off: their share grows only on the days they can take it. Leave and days off count less either way." },
  sharePreferredFirst: { label: "Preferred numbers come before the share", text: "On: a person’s own preferred minimum for a shift is met first, even over their share, and someone at their preferred maximum goes last. Off: the share comes first. Hard minimums and maximums always do." },
  shareFewDaysFirst: { label: "People with few possible days go first", text: "On: someone who is due a shift and has no more possible days left in the month than shifts due goes before people who are owed more." },
  shareExtraRequestsTie: { label: "Extra requested shifts don’t count later", text: "Earlier months only break ties. On: approved requests above the number a person was due in a month are left out of that tie-break, and only decide when it is even too. Off: every extra shift counts in the tie-break." },
};

type RuleAnswer = { rule: DistributionRule; value: boolean; before: { id: string; was: boolean }[] };
async function putJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) throw new Error("The server could not be reached.");
  if (!res.ok) throw new Error(await answerError(res));
  return res.json();
}

/** The four rules, each set for every shift with a monthly share at once. `saved` = the shifts as last saved. */
export function DistributionRulesBox({ saved, canEdit, onSaved, pushUndo }: {
  saved: readonly DistributionShift[];
  canEdit: boolean;
  onSaved: (patches: ShiftPatch[]) => void;
  pushUndo: (a: { label: string; execute: () => Promise<void> }) => void;
}) {
  const [status, setStatus] = useState<{ rule: DistributionRule; text: string; bad?: boolean; busy?: boolean } | null>(null);
  async function save(rule: DistributionRule, value: boolean) {
    setStatus({ rule, text: "Saving…", busy: true });
    try {
      const { before } = await putJson("/api/settings/distribution-rules", { rule, value }) as unknown as RuleAnswer;
      onSaved(before.map((b) => ({ id: b.id, [rule]: value })));
      setStatus({ rule, text: "Saved" });
      const changed = before.filter((b) => b.was !== value);
      if (changed.length > 0) pushUndo({ label: `Changed: ${RULES[rule].label}`, execute: () => undo(rule, changed) });
    } catch (e) {
      setStatus({ rule, text: e instanceof Error ? e.message : "Failed", bad: true });
    }
  }
  // Each shift goes back to what it had: they may have differed.
  async function undo(rule: DistributionRule, changed: RuleAnswer["before"]) {
    setStatus({ rule, text: "Saving…", busy: true });
    try {
      for (const b of changed) {
        await putJson("/api/settings/shift-types", { id: b.id, [rule]: b.was });
        onSaved([{ id: b.id, [rule]: b.was }]);
      }
      setStatus({ rule, text: "Undone" });
    } catch (e) {
      setStatus({ rule, text: `Undo failed: ${e instanceof Error ? e.message : ""}`, bad: true });
    }
  }
  const any = saved.some((s) => s.shareLimit);
  return (
    <div className="pt-2 border-t border-slate-700/50">
      <h3 className="text-sm font-medium text-slate-200">Distribution rules</h3>
      <div className="text-xs text-slate-400">
        For every shift with a monthly share (Settings › Shift Types › Distribute by).{!any && " No shift has one yet."}
      </div>
      <div className="mt-2 space-y-3">
        {DISTRIBUTION_RULES.map((rule) => {
          const state = ruleState(rule, saved);
          return (
            <label key={rule} className="flex items-start gap-3">
              <input type="checkbox" disabled={!canEdit || !state || !!status?.busy} checked={state?.value === true}
                ref={(el) => { if (el) el.indeterminate = state?.value === "mixed"; }}
                onChange={(e) => save(rule, e.target.checked)} className="mt-0.5 rounded border-slate-600 w-4 h-4 disabled:opacity-50" />
              <span>
                <span className="block text-sm text-slate-200">{RULES[rule].label}</span>
                <span className="block text-xs text-slate-400">
                  {RULES[rule].text}
                  {state?.value === "mixed" && <span className="ml-1 text-amber-400">Differs by shift: on only for {state.on.join(", ")}.</span>}
                  {status?.rule === rule && <span role={status.bad ? "alert" : undefined} className={`ml-2 ${status.bad ? "text-rose-400" : status.busy ? "text-slate-500" : "text-emerald-400"}`}>{status.text}</span>}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
