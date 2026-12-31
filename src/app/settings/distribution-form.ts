// Card #1327: "Distribute by" and the distribution rules in Settings: what the form shows, what a save sends, and how the
// server's answer and an Undo are applied. Shifts counted together are one load, so a save of one can change another.
import {
  basisAfterSave, DISTRIBUTION_RULES, isDistributeBy, loadBasis, shareGroupIds,
  type BasisShift, type DistributeBy, type DistributionRule, type FollowedShift,
} from "@/lib/shift-share-link";

export type DistributionShift = BasisShift & { code: string } & Partial<Record<DistributionRule, boolean>>;
export const BASIS_LABELS: Record<DistributeBy, string> = { unallocated: "Unallocated FTE", total: "Total FTE", head: "Equal per person" };

/** What this shift's load is distributed by once the form is saved; null when nothing in it has a monthly share. */
export function loadChoice(shiftId: string, saved: readonly DistributionShift[], form: readonly DistributionShift[], department: DistributeBy): DistributeBy | null {
  const ids = new Set([shiftId, ...shareGroupIds(shiftId, form)]);
  if (!form.some((s) => ids.has(s.id) && s.shareLimit)) return null;
  const after = basisAfterSave(shiftId, saved, form, isDistributeBy(form.find((s) => s.id === shiftId)?.distributeBy));
  const basis = after ? after.basis : loadBasis(shiftId, form);
  return isDistributeBy(basis) ? basis : department;
}

/** The other shifts with a monthly share that this save would distribute in another way. */
export function alsoChanged(shiftId: string, saved: readonly DistributionShift[], form: readonly DistributionShift[], department: DistributeBy): string[] {
  const next = loadChoice(shiftId, saved, form, department);
  const linked = new Set(shareGroupIds(shiftId, form));
  return next === null ? [] : form.filter((s) => linked.has(s.id) && s.shareLimit && (loadBasis(s.id, saved) ?? department) !== next).map((s) => s.code);
}

/**
 * What to send for a shift. The four distribution rules have their own save, and the settings that decide a load go only
 * when they were changed here: another page may have changed them since this one was loaded.
 */
export function shiftBody<S extends DistributionShift>(shift: S, saved: S | undefined): Partial<S> & { id: string } {
  const body: Partial<S> & { id: string } = { ...shift };
  for (const r of DISTRIBUTION_RULES) delete body[r];
  if (!saved) return body;
  if (!!shift.shareLimit === !!saved.shareLimit) delete body.shareLimit;
  if ((shift.shareWithShiftId ?? null) === (saved.shareWithShiftId ?? null)) delete body.shareWithShiftId;
  // Turning the share on always says by what. One that is off keeps what is stored: it must not decide for its load.
  if (!shift.shareLimit || (saved.shareLimit && (shift.distributeBy ?? null) === (saved.distributeBy ?? null))) delete body.distributeBy;
  return body;
}

/** The parts of a saved shift the server decides. */
export function serverPart(row: Record<string, unknown>): Partial<DistributionShift> {
  const keys = ["shareLimit", "distributeBy", "shareWithShiftId", ...DISTRIBUTION_RULES];
  return Object.fromEntries(keys.filter((k) => k in row).map((k) => [k, row[k]]));
}

export type ShiftPatch = { id: string } & Partial<DistributionShift>;
export const applyPatches = <S extends { id: string }>(list: S[], patches: readonly ShiftPatch[]): S[] =>
  list.map((s) => patches.filter((p) => p.id === s.id).reduce((a, p) => ({ ...a, ...p }), s));

/** What a save changed: the shift itself and the ones that followed it. */
export function answerPatches(id: string, row: Record<string, unknown>, followed: readonly FollowedShift[] | undefined): ShiftPatch[] {
  return [{ id, ...serverPart(row) }, ...(followed ?? []).map((f) => ({ id: f.id, distributeBy: f.distributeBy }))];
}

/** Two saves of one edit (the first stopped halfway): what each shift was before both, and what it is now. */
export function mergeFollowed(first: readonly FollowedShift[], second: readonly FollowedShift[]): FollowedShift[] {
  const by = new Map(first.map((f) => [f.id, f]));
  for (const f of second) by.set(f.id, { ...f, was: (by.get(f.id) ?? f).was });
  return [...by.values()];
}

export type ShiftAnswer = Record<string, unknown> & { followed?: FollowedShift[] };
/**
 * The rest of an Undo, after the edited shift is back: shifts that followed it and did not go back with it (the link is
 * gone again). Only those with a monthly share: one without has no say, and writing it would change its load.
 */
export async function restoreFollowed(
  followed: readonly FollowedShift[], undone: readonly FollowedShift[] | undefined, saved: readonly DistributionShift[],
  put: (body: { id: string; distributeBy: string | null }) => Promise<ShiftAnswer>, apply: (patches: ShiftPatch[]) => void,
): Promise<void> {
  const now = new Map(mergeFollowed(followed, undone ?? []).map((f) => [f.id, f.distributeBy]));
  for (const f of followed) {
    const shift = saved.find((s) => s.id === f.id);
    if (!shift?.shareLimit || now.get(f.id) === f.was) continue;
    try {
      const row = await put({ id: f.id, distributeBy: f.was });
      now.set(f.id, f.was);
      for (const o of row.followed ?? []) now.set(o.id, o.distributeBy);
      apply(answerPatches(f.id, row, row.followed));
    } catch (e) {
      throw new Error(`Undone, but not how ${shift.code} is distributed: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
}

/** The error of a refused request in plain words. */
export async function answerError(res: Response): Promise<string> {
  const j = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof j?.error === "string" ? j.error : `Save failed (${res.status})`;
}

/** One rule over every shift with a monthly share: on, off, or different per shift (`on` says where it is on). */
export function ruleState(rule: DistributionRule, saved: readonly DistributionShift[]): { value: boolean | "mixed"; on: string[] } | null {
  const shared = saved.filter((s) => s.shareLimit);
  if (shared.length === 0) return null;
  const on = shared.filter((s) => s[rule]).map((s) => s.code);
  return { value: on.length === 0 ? false : on.length === shared.length ? true : "mixed", on };
}
