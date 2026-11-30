/**
 * Card #611 slice 3: the Settings › File merge form's state. Header lists are edited as text,
 * one per line; numbers as typed text; "none" as a blank. The server checks the whole set.
 */
import { MERGE_BOUNDS, type MergeSettings } from "@/lib/merge-settings";

type NumberKey = keyof typeof MERGE_BOUNDS;
export const NUMBER_KEYS = Object.keys(MERGE_BOUNDS) as NumberKey[];

export type FileMergeDraft = Omit<MergeSettings, NumberKey | "dateHeaders" | "dayHeaders" | "sheetNamePattern" | "extraPermission"> &
  Record<NumberKey, string> & { dateHeaders: string; dayHeaders: string; sheetNamePattern: string; extraPermission: string };

export const linesOf = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
export const aliasesFromText = linesOf;

export function toDraft(s: MergeSettings): FileMergeDraft {
  const nums = Object.fromEntries(NUMBER_KEYS.map((k) => [k, String(s[k])])) as Record<NumberKey, string>;
  return {
    ...s,
    ...nums,
    dateHeaders: s.dateHeaders.join("\n"),
    dayHeaders: s.dayHeaders.join("\n"),
    sheetNamePattern: s.sheetNamePattern ?? "",
    extraPermission: s.extraPermission ?? "",
  };
}

export function fromDraft(d: FileMergeDraft): MergeSettings {
  const nums = Object.fromEntries(NUMBER_KEYS.map((k) => [k, Number(d[k].trim())])) as Record<NumberKey, number>;
  const sheet = d.sheetNamePattern.trim();
  return {
    ...d,
    ...nums,
    dateHeaders: linesOf(d.dateHeaders),
    dayHeaders: linesOf(d.dayHeaders),
    sheetNamePattern: sheet ? sheet : null,
    extraPermission: (d.extraPermission || null) as MergeSettings["extraPermission"],
  };
}
