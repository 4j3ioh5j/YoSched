import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAIRINGS_NOT_HERE, isNewPairing, pairingMenu, stampText, whenText } from "../merge-pairings-dialog";
import { MERGE_SKIP } from "@/lib/merge-skip";

// Card #1018 L3a: the Pairings dialog looks like the approved mockup M1c (_scratch/merge-proposal/template.html
// .prs/.pr, rendered in m3.png). Plan APPROVED #7270, with its notes: the menu's aria-label reaches the native
// select; dates are the app's time zone (card #320).
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const pairings = src("merge-pairings-dialog.tsx");
const pairSelect = src("pair-select.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

const T = (iso: string) => new Date(iso);
const ago = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString();

describe("isNewPairing: recorded and made in the last 10 minutes", () => {
  const now = T("2026-12-16T17:00:00Z");
  it("9 min new, 10 min and older not; the very instant is new", () => {
    expect(isNewPairing(ago(now, 9 * 60_000), now)).toBe(true);
    expect(isNewPairing(ago(now, 0), now)).toBe(true);
    expect(isNewPairing(ago(now, 10 * 60_000), now)).toBe(false);
    expect(isNewPairing(ago(now, 11 * 60_000), now)).toBe(false);
  });
  it("a stamp ahead of this computer's clock, none, or not a date is not new", () => {
    expect(isNewPairing(ago(now, -1000), now)).toBe(false);
    expect(isNewPairing(null, now)).toBe(false);
    expect(isNewPairing("not a date", now)).toBe(false);
  });
});

describe("stampText: new rows only the relative time (mockup 'just now'); older 'who · Mon D' in the app's zone", () => {
  const now = T("2026-12-16T17:00:00Z");
  it("just now under a minute; N min ago up to 10 minutes; who is left out on a new row", () => {
    expect(stampText({ createdBy: "Corey", createdAt: ago(now, 30_000) }, now, "UTC")).toBe("just now");
    expect(stampText({ createdBy: "Corey", createdAt: ago(now, 60_000) }, now, "UTC")).toBe("1 min ago");
    expect(stampText({ createdBy: null, createdAt: ago(now, 4 * 60_000 + 59_000) }, now, "UTC")).toBe("4 min ago");
    expect(stampText({ createdBy: "Corey", createdAt: ago(now, 9 * 60_000 + 59_000) }, now, "UTC")).toBe("9 min ago");
  });
  it("older rows: who · Mon D; the year when not this year; — for what is not recorded", () => {
    expect(stampText({ createdBy: "Corey", createdAt: "2026-11-20T12:00:00Z" }, now, "UTC")).toBe("Corey · Nov 20");
    expect(stampText({ createdBy: "Corey", createdAt: "2025-11-20T12:00:00Z" }, now, "UTC")).toBe("Corey · Nov 20, 2025");
    expect(stampText({ createdBy: null, createdAt: "2026-11-20T12:00:00Z" }, now, "UTC")).toBe("— · Nov 20");
    expect(stampText({ createdBy: "Corey", createdAt: null }, now, "UTC")).toBe("Corey · —");
    expect(stampText({ createdBy: null, createdAt: null }, now, "UTC")).toBe("—");
    expect(stampText({ createdBy: "Corey", createdAt: "not a date" }, now, "UTC")).toBe("Corey · —");
    // Ahead of this computer's clock: a date, never "just now".
    expect(stampText({ createdBy: "Corey", createdAt: "2026-12-16T17:01:00Z" }, now, "UTC")).toBe("Corey · Dec 16");
  });
  it("the day and the year are the app's zone's (review #7270 note 2): a day and a year boundary", () => {
    const at = "2027-01-01T03:30:00Z"; // Dec 31, 2026 19:30 in Los Angeles
    const later = T("2027-01-15T12:00:00Z");
    expect(whenText(at, later, "UTC")).toBe("Jan 1");
    expect(whenText(at, later, "America/Los_Angeles")).toBe("Dec 31, 2026");
    // "This year" is the zone's year at `now` too: Jan 1 03:00 UTC is still 2026 in Los Angeles.
    const newYear = T("2027-01-01T03:00:00Z");
    expect(whenText("2026-12-20T12:00:00Z", newYear, "America/Los_Angeles")).toBe("Dec 20");
    expect(whenText("2026-12-20T12:00:00Z", newYear, "UTC")).toBe("Dec 20, 2026");
    expect(stampText({ createdBy: "Ann", createdAt: "2026-12-31T23:30:00Z" }, T("2027-02-01T00:00:00Z"), "America/Los_Angeles")).toBe("Ann · Dec 31, 2026");
    expect(stampText({ createdBy: "Ann", createdAt: "2026-12-31T23:30:00Z" }, T("2027-02-01T00:00:00Z"), "Asia/Tokyo")).toBe("Ann · Jan 1");
  });
});

describe("pairingMenu: the row's menu as data for PairSelect", () => {
  const choices = [{ id: "a", label: "AB" }, { id: "b", label: "BC" }];
  const skip = { value: MERGE_SKIP, label: "Don't import" };
  it("the page's choices, then Don't import last", () => {
    expect(pairingMenu("a", choices)).toEqual([{ value: "a", label: "AB" }, { value: "b", label: "BC" }, skip]);
    expect(pairingMenu(MERGE_SKIP, choices)).toEqual([{ value: "a", label: "AB" }, { value: "b", label: "BC" }, skip]);
  });
  it("a row with no owner (two people) has — first; an owner the page lacks is shown as such", () => {
    expect(pairingMenu(null, choices)).toEqual([{ value: "", label: "—" }, { value: "a", label: "AB" }, { value: "b", label: "BC" }, skip]);
    expect(pairingMenu("gone", choices)[0]).toEqual({ value: "gone", label: PAIRINGS_NOT_HERE });
    expect(pairingMenu("gone", choices).at(-1)).toEqual(skip);
  });
});

describe("the M1c look", () => {
  const row = () => body(pairings, "data-pairing-row={kind}", "\n          </div>\n");
  it("the M1 box (560px, exact hexes), title 18px; Done with the .x look only for someone who can't edit (card #1020); no lead", () => {
    expect(pairings).toContain('className="flex w-[560px] max-w-[95vw] max-h-[85vh] flex-col rounded-xl border border-[#334155] bg-[#111827] px-[22px] py-5 shadow-[0_20px_50px_rgba(0,0,0,.5)] text-[#e2e8f0]"');
    expect(pairings).toContain('<div className="-mx-[22px] min-h-0 flex-1 overflow-y-auto px-[22px]">');
    expect(pairings).toContain('<h2 className="text-[18px] font-semibold text-[#e2e8f0]">Pairings</h2>');
    expect(pairings).toContain('{editor ? null : <button type="button" className="rounded-md bg-[#334155] px-2.5 py-1 text-[12px] font-medium text-[#cbd5e1] hover:bg-[#475569]" onClick={close}>Done</button>}');
    expect(pairings).not.toContain(">Close</button>");
    expect(pairings).not.toContain("PAIRINGS_FOOTER");
    expect(pairings).not.toContain("Changes apply the next time");
    expect(pairings).not.toContain("newest first.</p>");
  });
  it("section titles are the mockup's .prs h6", () => {
    expect(pairings).toContain('<h3 className="mb-1.5 mt-[14px] text-[12px] font-semibold uppercase tracking-[.04em] text-[#94a3b8]">{kind === "code" ? "Shifts" : "Staff"}</h3>');
    expect(pairings).toContain('<p className="text-[12px] text-[#64748b]">None remembered.</p>');
  });
  it("a row is the mockup's .pr; a new row (isNewPairing) is .pr.new", () => {
    expect(pairings).toContain('const PR = "flex flex-wrap items-center gap-x-[10px] gap-y-1 border-b border-[#1e293b] text-[13px]";');
    expect(pairings).toContain('const PR_OLD = "py-[7px]";');
    expect(pairings).toContain('const PR_NEW = "-mx-2 rounded-md bg-[#0f2e1d] px-2 py-[7px]";');
    expect(pairings).toContain("const look = moved ? PR_CHG : gone ? PR_OLD : isNewPairing(r.createdAt, now) ? PR_NEW : PR_OLD; // rev 2: .pr.gone is a plain row, struck through");
    expect(row()).toContain("className={`${PR} ${look}`}");
    expect(row()).toContain("data-pairing-new={isNewPairing(r.createdAt, now) || undefined}");
  });
  it("the row reads: the text (bold, 110px, full text on hover) → the menu, who · when, Remove as red text", () => {
    const r = row();
    expect(r).toContain('<span className={`w-[110px] shrink-0 truncate font-bold ${gone ? GONE : ""}`} title={`"${r.text}"`}>&quot;{r.text}&quot;</span>');
    expect(r).toContain('<span aria-hidden="true" className="text-[#64748b]">→</span>');
    expect(r).toContain('<PairSelect minWidth={120} aria-label={`"${r.text}" is read as`} disabled={!editable || saving || gone} value={moved ? d.to ?? "" : r.to ?? ""} none={null} options={pairingMenu(r.to, kind === "code" ? shiftTypes.map((s) => ({ id: s.id, label: s.code })) : staff.map((s) => ({ id: s.id, label: s.initials })))} onChange={(v) => pick(kind, r, v)} />');
    expect(r).toContain('<span data-pairing-stamp className="flex-1 text-[12px] text-[#64748b]"><span className={gone ? GONE : undefined}>{stampText(r, now, zone)}</span>');
    expect(r).toContain('className="rounded text-[12px] text-[#fca5a5] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving} onClick={() => pick(kind, r, null)}>Remove</button>');
    // Notes on their own line inside the row.
    expect(r).toContain('{r.conflict ? <span className="basis-full text-[12px] text-[#fbbf24]">{PAIRINGS_CONFLICT}</span> : null}');
    expect(r).toContain('{rowNote[k] ? <span data-pairing-note className="basis-full text-[12px] text-[#fbbf24]">{rowNote[k]}</span> : null}');
    expect(r).not.toMatch(/<select /);
  });
  it("now is taken once per load, with the list; dates use the app's zone", () => {
    const load = body(pairings, "const load = useCallback(", "}, []);");
    expect(load.indexOf("setNow(new Date());")).toBeGreaterThan(-1);
    expect(load.indexOf("setNow(new Date());")).toBeLessThan(load.indexOf("setList(b as List);"));
    expect(pairings).toContain("const { zone } = useTimeZone();");
    expect(pairings).toContain('import { useTimeZone } from "./time-zone-provider";');
    expect(pairings).toContain('import { PairSelect } from "./pair-select";');
  });
});

describe("PairSelect, shared (src/app/pair-select.tsx)", () => {
  const ps = () => body(pairSelect, "export function PairSelect(", "\n}\n");
  it("the drawn .sel box, min width as asked (150 by default), the native select over it", () => {
    const p = ps();
    expect(p).toContain("minWidth = 150");
    expect(p).toContain("style={{ minWidth }}");
    expect(p).toContain("relative ml-auto inline-flex items-center rounded-md border border-[#475569] bg-[#1e293b] px-2 py-1 text-[#e2e8f0] focus-within:ring-2 focus-within:ring-blue-500");
    expect(p).toContain('<span aria-hidden="true"');
    expect(p).toContain("absolute inset-0 h-full w-full cursor-pointer opacity-0");
  });
  it("disabled reaches the native select and dims the box; aria-label reaches the native select (review #7270 note 1)", () => {
    const p = ps();
    expect(p).toContain('${disabled ? "cursor-not-allowed opacity-50" : ""}');
    expect(p).toMatch(/<select data-pair-select aria-label=\{ariaLabel\} disabled=\{disabled\}/);
    expect(p).toContain('"aria-label": ariaLabel');
  });
  it("the Discrepancies window imports it (card #1018 L2b: the rows moved there); no copy anywhere", () => {
    const disc = src("merge-discrepancies-dialog.tsx");
    expect(disc).toContain('import { PairSelect } from "./pair-select";');
    expect(disc).not.toContain("function PairSelect(");
    expect(src("merge-file-dialog.tsx")).not.toContain("function PairSelect(");
  });
});

describe("card #1020: mockup M1c rev 2 (Save and Cancel)", () => {
  const row = () => body(pairings, "data-pairing-row={kind}", "\n          </div>\n");
  it("a change is .pr.chg (blue edge) with \"· changed\"; a Remove is struck through with Undo", () => {
    expect(pairings).toContain('const PR_CHG = "-mx-2 rounded-md bg-[#0f1d36] px-2 py-[7px] shadow-[inset_3px_0_0_#3b82f6]";');
    expect(pairings).toContain('const GONE = "opacity-45 line-through";');
    expect(row()).toContain('{moved ? <span className="text-[11px] text-[#93c5fd]"> · changed</span> : null}');
    expect(row()).toContain('data-pairing-undo className="rounded text-[12px] text-[#93c5fd]');
    expect(row()).toContain("disabled={!editable || saving || gone}");
    expect(row()).toContain('value={moved ? d.to ?? "" : r.to ?? ""}');
  });
  it("Save and Cancel are the Discrepancies buttons, with the count on the right (.pfoot); only for editors", () => {
    const foot = body(pairings, "{editor ? (\n          <>", "\n        ) : null}");
    expect(foot).toContain('<div className="mt-4 flex items-center gap-[10px] border-t border-[#1e293b] pt-[14px]">');
    expect(foot).toContain('<button data-pairings-save type="button" disabled={saving || drafts.size === 0} onClick={() => void save()}');
    expect(foot).toContain('className="rounded-lg bg-[#2563eb] px-4 py-[9px] text-[14px] font-semibold text-white hover:bg-[#1d4ed8] disabled:opacity-45 disabled:hover:bg-[#2563eb]">Save</button>');
    expect(foot).toContain('<button data-pairings-cancel type="button" onClick={close}');
    expect(foot).toContain('className="rounded-lg bg-[#334155] px-4 py-[9px] text-[14px] font-medium text-[#e2e8f0] hover:bg-[#475569]">Cancel</button>');
    expect(foot).toContain('<span data-pairings-left className="ml-auto text-[12px] text-[#64748b]">{saving ? "Saving…" : footText(drafts.size)}</span>');
  });
});
