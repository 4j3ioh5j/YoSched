import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAIRINGS_NOT_HERE, changedTexts, pairingOptions, stampText, whenText } from "../merge-pairings-dialog";
import { MERGE_SKIP } from "@/lib/merge-skip";
import { gridModalOpen } from "@/lib/grid-modal-guard";
import type { ChangedPairing } from "@/lib/merge-reconcile";

// Card #993 P3c-2 (plan §4): the Pairings list. The GET is tested on a real database in
// src/lib/__tests__/merge-pairing-db-993.test.ts; these test the dialog's helpers and pin its wiring.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const pairings = src("merge-pairings-dialog.tsx");
const dialog = src("merge-file-dialog.tsx");
const grid = src("schedule-grid.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

describe("who and when under a row", () => {
  const now = new Date(2026, 11, 16, 9, 30);
  it("just now under a minute; Mon D this year; the year otherwise; — when not recorded", () => {
    expect(whenText(new Date(2026, 11, 16, 9, 29, 30).toISOString(), now)).toBe("just now");
    expect(whenText(new Date(2026, 11, 16, 9, 29).toISOString(), now)).toBe("Dec 16");
    expect(whenText(new Date(2026, 0, 3, 8).toISOString(), now)).toBe("Jan 3");
    expect(whenText(new Date(2025, 11, 31, 8).toISOString(), now)).toBe("Dec 31, 2025");
    expect(whenText(null, now)).toBe("—");
    expect(whenText("not a date", now)).toBe("—");
    // A stamp ahead of this computer's clock is a date, not "just now".
    expect(whenText(new Date(2026, 11, 16, 9, 31).toISOString(), now)).toBe("Dec 16");
  });
  it("<who> · <when>; — alone when neither is recorded", () => {
    expect(stampText({ createdBy: "Ann", createdAt: new Date(2026, 10, 2).toISOString() }, now)).toBe("Ann · Nov 2");
    expect(stampText({ createdBy: null, createdAt: new Date(2026, 10, 2).toISOString() }, now)).toBe("— · Nov 2");
    expect(stampText({ createdBy: "Ann", createdAt: null }, now)).toBe("Ann · —");
    expect(stampText({ createdBy: null, createdAt: null }, now)).toBe("—");
  });
});

describe("the select shows what is stored", () => {
  const choices = [{ id: "a", label: "AB" }, { id: "b", label: "BC" }];
  it("an owner the page lacks is shown as such, never as the first choice", () => {
    expect(pairingOptions("gone", choices)).toEqual([{ id: "gone", label: PAIRINGS_NOT_HERE }, ...choices]);
    expect(pairingOptions("a", choices)).toEqual(choices);
    expect(pairingOptions(MERGE_SKIP, choices)).toEqual(choices);
    expect(pairingOptions(null, choices)).toEqual(choices);
  });
  it("Don't import is the last choice; a row with no owner (two people) shows —", () => {
    const sel = body(pairings, "<select", "</select>");
    expect(sel).toMatch(/value=\{r\.to \?\? ""\}/);
    expect(sel).toContain('{r.to === null ? <option value="">—</option> : null}');
    expect(sel.trim().endsWith("<option value={MERGE_SKIP}>Don&apos;t import</option>")).toBe(true);
  });
});

describe("the Pairings dialog", () => {
  const save = () => body(pairings, "async function save(", "\n  }\n");
  const load = () => body(pairings, "const load = useCallback(", "}, []);");
  it("a change or Remove is one PUT naming the owner this list loaded; Remove is to null", () => {
    expect(save()).toMatch(/fetch\("\/api\/settings\/file-merge\/pairing", \{\n\s*method: "PUT"/);
    expect(save()).toContain("body: JSON.stringify({ kind, text: r.text, to, expect: r.to })");
    expect(pairings).toMatch(/onClick=\{\(\) => void save\(kind, r, null\)\}>Remove<\/button>/);
    expect(pairings).toMatch(/onChange=\{\(e\) => void save\(kind, r, e\.target\.value\)\}/);
  });
  it("409 → \"Changed meanwhile: reload the list.\" on the row, and the list reloads", () => {
    expect(save()).toMatch(/res\.status === 409 \? PAIRINGS_STALE/);
    expect(pairings).toContain('export const PAIRINGS_STALE = "Changed meanwhile: reload the list.";');
    const s = save();
    expect(s.indexOf("await load();")).toBeGreaterThan(s.indexOf("PAIRINGS_STALE"));
  });
  it("a reply for a closed list or an older request is dropped", () => {
    expect(load()).toMatch(/const my = \+\+seq\.current;/);
    expect(load()).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return;/);
    expect(save()).toMatch(/const my = \+\+seq\.current;/);
    expect(save()).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return;/);
    // Close and unmount both move the sequence on.
    expect(pairings).toMatch(/const close = \(\) => \{ seq\.current\+\+; onClose\(changedTexts\(changed\.current, pending\.current\)\); \};/);
    expect(pairings).toMatch(/return \(\) => \{ mounted\.current = false; seq\.current\+\+; \};/);
  });
  it("close names every text a change may have reached: taken, unanswered, or still on its way (review #7143 W2)", () => {
    const s = save();
    // On its way from the send; settled (taken or refused) when the reply comes, even after close.
    expect(s.indexOf("pending.current.set(k, text);")).toBeLessThan(s.indexOf("await fetch("));
    const reply = s.slice(s.indexOf("await fetch("), s.indexOf("if (my !== seq.current || !mounted.current) return;"));
    expect(reply).toContain("pending.current.delete(k);");
    expect(reply).toContain("if (res.ok) changed.current.set(k, text);");
    // No answer: it may have committed, and stays changed.
    const caught = s.slice(s.indexOf("} catch (e) {"));
    expect(caught.indexOf("changed.current.set(k, text);")).toBeLessThan(caught.indexOf("if (my === seq.current"));
    const a: ChangedPairing = { kind: "code", normalized: "DAYS" };
    const b: ChangedPairing = { kind: "name", normalized: "KIM" };
    expect(changedTexts(new Map<string, ChangedPairing>([["code|DAYS", a]]), new Map<string, ChangedPairing>([["name|KIM", b], ["code|DAYS", a]]))).toEqual([a, b]);
    expect(changedTexts(new Map(), new Map())).toEqual([]);
  });
  it("read-only without settings:edit; a two-person row is never editable; an old server says so", () => {
    expect(pairings).toContain('export const PAIRINGS_READ_ONLY = "Only people who can edit Settings can change pairings.";');
    expect(pairings).toMatch(/\{!list\.mayEdit \? <p data-pairings-read-only/);
    expect(pairings).toMatch(/const editable = !!list\?\.mayEdit && !r\.conflict;/);
    expect(save()).toMatch(/if \(!list\?\.mayEdit \|\| saving \|\| r\.conflict\) return;/);
    expect(load()).toMatch(/if \(r\.status === 405\) \{ setError\(PAIRINGS_OLD_SERVER\); return; \}/);
    expect(pairings).toContain('export const PAIRINGS_OLD_SERVER = "This YoSched cannot list pairings yet.";');
  });
  it("footer, and Escape closes it", () => {
    expect(pairings).toContain('export const PAIRINGS_FOOTER = "Changes apply the next time a file is shown on the schedule.";');
    expect(pairings).toContain("useEscape(close);");
  });
});

describe("opened from the merge dialog's More ▾", () => {
  const more = () => body(dialog, "const moreItems: MoreItem[] = [", "\n  ];\n");
  it("Pairings… (count once loaded) and Save these columns as a layout sit in More ▾", () => {
    expect(more()).toMatch(/data: "data-merge-pairings", label: <>Pairings…\{pairingsCount !== null && <small className="text-\[#64748b\]"> · \{pairingsCount\}<\/small>\}<\/>, onSelect: \(\) => setPairingsOpen\(true\) \}/);
    expect(more()).toContain('label: "Save these columns as a layout"');
    expect(dialog.match(/Save these columns as a layout/g)).toHaveLength(1);
    expect(body(dialog, "data-merge-reconcile", "data-merge-asks")).not.toContain("Save these columns");
  });
  it("the dialog ignores Escape while the list is open; closing after a change invalidates the review", () => {
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !moreOpen) close(); });");
    expect(dialog).not.toMatch(/useEscape\(close\)/);
    expect(dialog).toMatch(/<MergePairingsDialog staff=\{staff\} shiftTypes=\{shiftTypes\} onLoaded=\{pairingsLoaded\}\n\s*onClose=\{\(changed\) => \{ setPairingsOpen\(false\); if \(changed\.length\) forgetPairings\(changed\); \}\} \/>/);
    // Review #7143 W1: the upload's own choices for those texts and the stale remembered copies go too.
    const f = body(dialog, "const forgetPairings = ", "\n  };");
    expect(f).toContain("invalidate();");
    expect(f).toContain("forgetChangedPairings({ codes, names, columns }, kept, changed)");
    for (const set of ["setCodes(r.codes)", "setNames(r.names)", "setColumns(r.columns)", "setKept(r.kept)"]) expect(f).toContain(set);
  });
});

describe("opened from the FM bar", () => {
  it("Pairings… in the bar's More menu (card #993 P5-2); the list is a grid modal (keys and clipboard)", () => {
    const bar = body(grid, "Card #993: the orange FM bar", "onDone={turnFileChangesOff}");
    expect(bar).toContain("onPairings={() => setShowPairings(true)}");
    expect(src("fm-more-menu.tsx")).toMatch(/data-fm-pairings[^\n]*onClick=\{pick\(p\.onPairings\)\}>Pairings…<\/button>/);
    expect(grid).toMatch(/\{showPairings && \(\n\s*<MergePairingsDialog staff=\{staff\} shiftTypes=\{shiftTypes\} onClose=\{\(\) => setShowPairings\(false\)\} \/>/);
    expect(grid).toMatch(/const modalOpen = gridModalOpen\(\{[^}]*showPairings, showMergeHistory, showFmMore: fmMoreOpen \}\)/);
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false };
    expect(gridModalOpen({ ...none, showPairings: true })).toBe(true);
  });
});
