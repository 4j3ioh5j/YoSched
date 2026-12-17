import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAIRINGS_NOT_HERE, pairingOptions, stampText, whenText } from "../merge-pairings-dialog";
import { MERGE_SKIP } from "@/lib/merge-skip";
import { gridModalOpen } from "@/lib/grid-modal-guard";

// Card #993 P3c-2 (plan §4): the Pairings list. The GET is tested on a real database in
// src/lib/__tests__/merge-pairing-db-993.test.ts; these test the dialog's helpers and pin its wiring.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const pairings = src("merge-pairings-dialog.tsx");
const dialog = src("merge-file-dialog.tsx");
const grid = src("schedule-grid.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

describe("who and when under a row", () => {
  // Card #1018 L3a: in the app's zone (UTC here); new rows (the last 10 minutes) are tested in
  // merge-pairings-look-1018.test.ts.
  const now = new Date("2026-12-16T09:30:00Z");
  it("Mon D this year; the year otherwise; — when not recorded", () => {
    expect(whenText("2026-12-16T09:29:00Z", now, "UTC")).toBe("Dec 16");
    expect(whenText("2026-01-03T08:00:00Z", now, "UTC")).toBe("Jan 3");
    expect(whenText("2025-12-31T08:00:00Z", now, "UTC")).toBe("Dec 31, 2025");
    expect(whenText(null, now, "UTC")).toBe("—");
    expect(whenText("not a date", now, "UTC")).toBe("—");
    // A stamp ahead of this computer's clock is a date, not "just now".
    expect(whenText("2026-12-16T09:31:00Z", now, "UTC")).toBe("Dec 16");
  });
  it("<who> · <when>; — alone when neither is recorded", () => {
    expect(stampText({ createdBy: "Ann", createdAt: "2026-11-02T12:00:00Z" }, now, "UTC")).toBe("Ann · Nov 2");
    expect(stampText({ createdBy: null, createdAt: "2026-11-02T12:00:00Z" }, now, "UTC")).toBe("— · Nov 2");
    expect(stampText({ createdBy: "Ann", createdAt: null }, now, "UTC")).toBe("Ann · —");
    expect(stampText({ createdBy: null, createdAt: null }, now, "UTC")).toBe("—");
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
  it("Don't import is the last choice; a row with no owner (two people) shows — (card #1018 L3a: as data, pairingMenu)", () => {
    const sel = body(pairings, "<PairSelect ", "/>");
    expect(sel).toMatch(/value=\{moved \? d\.to \?\? "" : r\.to \?\? ""\} none=\{null\}/);
    expect(sel).toContain("options={pairingMenu(r.to, ");
  });
});

describe("the Pairings dialog", () => {
  const save = () => body(pairings, "async function save(", "\n  }\n");
  const pick = () => body(pairings, "function pick(", "\n  }\n");
  const load = () => body(pairings, "const load = useCallback(", "}, []);");
  it("card #1020: a pick or Remove only marks the row; Save sends every change at once to the batch route", () => {
    expect(pick()).toContain("setDrafts(draftAfterPick(draftsRef.current, kind, r, to));");
    expect(pick()).not.toContain("fetch(");
    expect(pairings).toMatch(/onClick=\{\(\) => pick\(kind, r, null\)\}>Remove<\/button>/);
    expect(pairings).toMatch(/onClick=\{\(\) => pick\(kind, r, r\.to\)\}>Undo<\/button>/);
    expect(pairings).toMatch(/onChange=\{\(v\) => pick\(kind, r, v\)\}/);
    // Card #1018 L3b: with no column Remove, the same route and body as before (saveRouteOf(0) is /pairings).
    expect(save()).toMatch(/fetch\(saveRouteOf\(cols\.length\), \{\n\s*method: "POST"/);
    expect(save()).toContain("body: JSON.stringify(cols.length ? { changes, columns: columnBatchOf(colDraftsRef.current) } : { changes }),");
    expect(save()).toContain("const changes = batchOf(draftsRef.current);");
    // The dialog no longer writes one pairing at a time.
    expect(pairings).not.toMatch(/method: "PUT"/);
  });
  it("card #1020: 409 reloads the list, drops the stale rows' changes and marks them; 400 marks the refused row and keeps every change", () => {
    const s = save();
    const c409 = s.slice(s.indexOf("if (res.status === 409)"), s.indexOf("if (res.status === 400"));
    expect(c409).toContain("await load(stale.map((x) => draftKey(x.kind, x.normalized)), staleCols);");
    expect(load()).toContain("for (const k of stale) kept.delete(k);");
    expect(load()).toContain("const fixed = reconcileDrafts(kept, b as List);");
    expect(load()).toContain("marked.map((k) => [k, PAIRINGS_STALE])");
    expect(s).toContain("if (res.status === 400 && b?.refused) { setRowNote({ [draftKey(b.refused.kind, b.refused.normalized)]: b.error ?? `The server answered ${res.status}.` }); return; }");
    expect(s).toContain("if (res.status === 404 || res.status === 405) { setSaveError(PAIRINGS_OLD_SERVER_SAVE); return; }");
    expect(pairings).toContain('export const PAIRINGS_REFUSED_STATUSES: readonly number[] = [400, 403, 404, 405, 409];');
  });
  it("a reply for a closed list or an older request is dropped", () => {
    expect(load()).toMatch(/const my = \+\+seq\.current;/);
    expect(load()).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return;/);
    expect(save()).toMatch(/const my = \+\+seq\.current;/);
    expect(save()).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return;/);
    expect(pairings).toMatch(/return \(\) => \{ mounted\.current = false; seq\.current\+\+; \};/);
  });
  it("review #7304: every close reports the ledger, once; the ledger is settled before a late reply is dropped", () => {
    expect(pairings).toContain("const close = () => { if (closed.current) return; closed.current = true; seq.current++; onClose(ledger.current.report(), colLedger.current.report()); };");
    // The only onClose call is close's.
    expect(pairings.match(/onClose\(/g)).toHaveLength(1);
    const s = save();
    expect(s.indexOf("ledger.current.start(")).toBeLessThan(s.indexOf("await fetch("));
    const caught = s.slice(s.indexOf("} catch {"), s.indexOf("// Settled whatever"));
    expect(caught.indexOf('ledger.current.settle(token, "unknown");')).toBeLessThan(caught.indexOf("if (my !== seq.current"));
    const reply = s.slice(s.indexOf("// Settled whatever"));
    // Card #1023: the reply is settled by settleReply (body first; tested in merge-pairings-drafts-1020.test.ts).
    expect(reply.indexOf("await settleReply(ledger.current, token, res, PAIRINGS_REFUSED_STATUSES);")).toBeGreaterThan(-1);
    expect(reply.indexOf("await settleReply(ledger.current, token, res, PAIRINGS_REFUSED_STATUSES);")).toBeLessThan(reply.indexOf("if (my !== seq.current"));
    expect(reply).not.toContain("res.json(");
    expect(s).toContain("if (res.ok) { close(); return; }");
  });
  it("review #7307: a 409's rows are recorded as changed elsewhere before a late reply is dropped; every load feeds the ledger", () => {
    const s = save();
    const reply = s.slice(s.indexOf("// Settled whatever"));
    expect(reply.indexOf("const { body: b, stale } = await settleReply(")).toBeGreaterThan(-1);
    expect(reply.indexOf("const { body: b, stale } = await settleReply(")).toBeLessThan(reply.indexOf("if (my !== seq.current"));
    expect(load()).toContain("ledger.current.seen(b as List);");
    expect(load().indexOf("ledger.current.seen(b as List);")).toBeLessThan(load().indexOf("reconcileDrafts("));
  });
  it("read-only without settings:edit; a two-person row is never editable; an old server says so", () => {
    expect(pairings).toContain('export const PAIRINGS_READ_ONLY = "Only people who can edit Settings can change pairings.";');
    expect(pairings).toMatch(/\{!list\.mayEdit \? <p data-pairings-read-only/);
    expect(pairings).toMatch(/const editable = !!list\?\.mayEdit && !r\.conflict;/);
    expect(pick()).toMatch(/if \(!list\?\.mayEdit \|\| saving \|\| r\.conflict\) return;/);
    expect(save()).toMatch(/if \(!list\?\.mayEdit \|\| saving \|\| draftsRef\.current\.size \+ colDraftsRef\.current\.size === 0\) return;/);
    expect(load()).toMatch(/if \(r\.status === 405\) \{ setError\(PAIRINGS_OLD_SERVER\); return; \}/);
    expect(pairings).toContain('export const PAIRINGS_OLD_SERVER = "This YoSched cannot list pairings yet.";');
  });
  it("Escape closes it (= Cancel); the dim area closes it only for someone who can't edit (card #1020)", () => {
    expect(pairings).toContain("useEscape(close);");
    expect(pairings).toContain('<div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={editor ? undefined : close}>');
  });
});

describe("opened from the merge dialog's More ▾", () => {
  const more = () => body(dialog, "const moreItems: MoreItem[] = [", "\n  ];\n");
  it("Pairings… (count once loaded) and Save these columns as a layout sit in More ▾", () => {
    expect(more()).toMatch(/data: "data-merge-pairings", label: <>Pairings…\{pairingsCount !== null && <small className="text-\[#64748b\]"> · \{pairingsCount\}<\/small>\}<\/>, onSelect: \(\) => setPairingsOpen\(true\) \}/);
    expect(more()).toContain('label: "Save these columns as a layout"');
    expect(dialog.match(/Save these columns as a layout/g)).toHaveLength(1);
    // Card #1018 L2b: the rows are in the Discrepancies window, which has no such button.
    expect(readFileSync(join(__dirname, "../merge-discrepancies-dialog.tsx"), "utf8")).not.toContain("Save these columns");
  });
  it("the dialog ignores Escape while the list is open; closing after a change invalidates the review", () => {
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !timelineAt && !moreOpen && !discOpen) close(); });");
    expect(dialog).not.toMatch(/useEscape\(close\)/);
    expect(dialog).toMatch(/<MergePairingsDialog staff=\{staff\} shiftTypes=\{shiftTypes\} onLoaded=\{pairingsLoaded\}\n\s*onClose=\{\(changed, removed\) => \{ setPairingsOpen\(false\); if \(changed\.length \|\| removed\.length\) forgetAfterPairings\(changed, removed\); \}\} \/>/);
    // Review #7143 W1: the upload's own choices for those texts and the stale remembered copies go too;
    // review #7420 W1: in one step with the removed columns (forgetAfterPairingsClose, tested in merge-file-columns-list-l3b).
    const f = body(dialog, "const forgetAfterPairings = ", "\n  };");
    expect(f).toContain("invalidate();");
    expect(f).toContain("const r = forgetAfterPairingsClose({ codes, names, columns, dateCols }, kept, changed, removed);");
    for (const set of ["setCodes(r.codes)", "setNames(r.names)", "setColumns(r.columns)", "setDateCols(r.dateCols)", "setKept(r.kept)"]) expect(f).toContain(set);
    expect(dialog.match(/setColumns\(r\.columns\)/g)).toHaveLength(1);
  });
});

describe("opened from the FM bar", () => {
  it("Pairings… in the bar's More menu (card #993 P5-2); the list is a grid modal (keys and clipboard)", () => {
    const bar = body(grid, "Card #993: the orange FM bar", "onDone={turnFileChangesOff}");
    expect(bar).toContain("onPairings={() => setShowPairings(true)}");
    expect(src("fm-more-menu.tsx")).toMatch(/data-fm-pairings[^\n]*onClick=\{pick\(p\.onPairings\)\}>Pairings…<\/button>/);
    expect(grid).toMatch(/\{showPairings && \(\n\s*<MergePairingsDialog staff=\{staff\} shiftTypes=\{shiftTypes\} onClose=\{\(\) => setShowPairings\(false\)\} \/>/);
    expect(grid).toMatch(/const modalOpen = gridModalOpen\(\{[^}]*showPairings, showMergeHistory, showFmMore: fmMoreOpen \|\| fcExportOpen, showConnector, showTimeline: timelineAt !== null \}\)/);
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen({ ...none, showPairings: true })).toBe(true);
  });
});
