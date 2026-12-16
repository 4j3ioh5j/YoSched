/**
 * Card #993 P5-1: what "Show on schedule" records as the file's agreed values. Where the file and
 * YoSched already hold the same value, both sides agree, as Apply recorded them before it retired
 * (P5-3). Only cells whose stored agreed value would change, or that still carry a rejection to clear
 * (review #7168 W1: Apply cleared those too), so a re-Show of a file that agrees writes nothing.
 * All inputs are read under the merge locks by the caller.
 */
const day = (d: Date) => d.toISOString().slice(0, 10);

export function agreementAtShow(
  equal: readonly { staffId: string; date: string; shiftTypeId: string | null }[],
  baselines: readonly { staffId: string; date: Date; value: string | null }[],
  rejections: readonly { staffId: string; date: Date }[],
): { staffId: string; date: string; value: string | null }[] {
  const agreed = new Map<string, string | null>(baselines.map((b) => [`${b.staffId}|${day(b.date)}`, b.value]));
  const rejected = new Set(rejections.map((r) => `${r.staffId}|${day(r.date)}`));
  const out: { staffId: string; date: string; value: string | null }[] = [];
  for (const e of equal) {
    const k = `${e.staffId}|${e.date}`;
    if (agreed.has(k) && agreed.get(k) === e.shiftTypeId && !rejected.has(k)) continue;
    out.push({ staffId: e.staffId, date: e.date, value: e.shiftTypeId });
  }
  return out;
}
