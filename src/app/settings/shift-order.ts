// Card #1331: the order of the shift list. Only a drag writes it; a save of one shift never does.
import { answerError } from "./distribution-form";

/** The list with the row at `from` moved to `to`. */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}

/** The list in the order of `ids`; rows not named there (added meanwhile) stay last. */
export function inOrder<T extends { id: string }>(list: readonly T[], ids: readonly string[]): T[] {
  const place = new Map(ids.map((id, i) => [id, i]));
  return [...list].sort((a, b) => (place.get(a.id) ?? ids.length) - (place.get(b.id) ?? ids.length));
}

/** Saves the order. The text to show when it was not saved, or null. */
export async function saveShiftOrder(ids: readonly string[]): Promise<string | null> {
  const res = await fetch("/api/settings/shift-types/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  }).catch(() => null);
  if (!res) return "The server could not be reached, so the new order may not be saved. Reload the page to check.";
  return res.ok ? null : `The new order was not saved: ${await answerError(res)}`;
}
