import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PAIRINGS_COLUMNS_OLD_SERVER, PairingsColumns, columnNoteKey, columnStampText } from "../merge-pairings-dialog";
import type { FileColumns } from "@/lib/merge-file-columns-list";

// Card #1018 L3b: the Pairings dialog's Columns section (each file's remembered column and date
// answers, card #1021), with Remove. The server list and the save route are tested on a real database in
// src/lib/__tests__/merge-pairings-columns-db-1018.test.ts; the draft helpers in
// src/lib/__tests__/merge-file-columns-list-l3b.test.ts. These render the section and pin the wiring.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const pairings = src("merge-pairings-dialog.tsx");
const dialog = src("merge-file-dialog.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

const NOW = new Date("2026-12-17T12:00:00Z");
const FILES: FileColumns[] = [{
  id: "mf", name: "ICU roster",
  columns: [
    { id: "r0", role: "date", header: "DATE", normalized: "DATE", nth: 1, answer: `Dates (the 2nd "DATE" column)`, gone: false, updatedAt: "2026-11-02T10:00:00Z" },
    { id: "r1", role: "column", header: "ICU COL", normalized: "ICU COL", answer: "ICU", gone: false, updatedAt: "2026-12-17T11:58:00Z" },
    { id: "r2", role: "column", header: "OLD", normalized: "OLD", answer: "(deleted: asked again)", gone: true, updatedAt: "2025-05-01T10:00:00Z" },
  ],
}];
const render = (p: Partial<Parameters<typeof PairingsColumns>[0]> = {}) => renderToStaticMarkup(createElement(PairingsColumns, {
  files: FILES, removed: new Map(), editor: true, saving: false, now: NOW, zone: "UTC", notes: {}, onRemove() {}, ...p,
}));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const rows = (html: string) => html.split('data-pairing-row="column"').slice(1);

describe("the Columns section", () => {
  it("one sub-heading per file; rows \"HEADER\" → answer, then when; Remove for each", () => {
    const html = render();
    expect(text(html)).toBe(`Columns ICU roster "DATE" → Dates (the 2nd "DATE" column) Nov 2 Remove "ICU COL" → ICU 2 min ago Remove "OLD" → (deleted: asked again) May 1, 2025 Remove`);
    expect(rows(html)).toHaveLength(3);
    // A row answered in the last 10 minutes is green, as the other sections' new rows.
    expect(rows(html)[1]).toContain("data-pairing-new");
    // A gone target reads dimmer.
    expect(rows(html)[2]).toContain("italic");
  });
  it("a Remove not saved yet is struck through with Undo; the others keep Remove; Saving disables both", () => {
    const html = render({ removed: new Map([["r1", {}]]) });
    const r = rows(html);
    expect(r[1]).toContain('data-pairing-draft="removed"');
    expect(r[1]).toContain("line-through");
    expect(r[1]).toMatch(/data-pairing-col-undo[^>]*>Undo<\/button>/);
    expect(r[1]).not.toContain("data-pairing-col-remove");
    expect(r[0]).toContain("data-pairing-col-remove");
    expect(r[0]).not.toContain("data-pairing-col-undo");
    expect(r[0]).not.toContain("line-through");
    expect(render({ saving: true, removed: new Map([["r1", {}]]) }).match(/disabled=""/g)).toHaveLength(3);
  });
  it("read-only: the rows without Remove or Undo", () => {
    const html = render({ editor: false, removed: new Map([["r1", {}]]) });
    expect(html).not.toContain("<button");
    expect(rows(html)).toHaveLength(3);
  });
  it("a note under its row (a 409's mark), keyed by the row id", () => {
    const html = render({ notes: { [columnNoteKey("r2")]: "Someone else changed this meanwhile" } });
    expect(rows(html)[2]).toContain("Someone else changed this meanwhile");
    expect(rows(html)[1]).not.toContain("data-pairing-note");
    expect(columnNoteKey("r2")).toBe("column|r2"); // never a pairing key ("code|…", "name|…")
  });
  it("an older server (no files) says so; none remembered says so", () => {
    expect(text(render({ files: undefined }))).toBe(`Columns ${PAIRINGS_COLUMNS_OLD_SERVER}`);
    expect(PAIRINGS_COLUMNS_OLD_SERVER).toBe("This YoSched cannot list remembered columns yet.");
    expect(text(render({ files: [] }))).toBe("Columns None remembered.");
  });
  it("the stamp: when it was last answered (no who: not stored); just now / N min ago when new", () => {
    expect(columnStampText({ updatedAt: "2026-12-17T11:59:40Z" }, NOW, "UTC")).toBe("just now");
    expect(columnStampText({ updatedAt: "2026-12-17T11:55:00Z" }, NOW, "UTC")).toBe("5 min ago");
    expect(columnStampText({ updatedAt: "2026-12-01T10:00:00Z" }, NOW, "UTC")).toBe("Dec 1");
    expect(columnStampText({ updatedAt: "2026-12-01T03:00:00Z" }, NOW, "America/Los_Angeles")).toBe("Nov 30");
  });
});

describe("the dialog's wiring", () => {
  const save = () => body(pairings, "async function save(", "\n  }\n");
  const load = () => body(pairings, "const load = useCallback(", "}, []);");
  it("the section comes after Staff, fed the column drafts", () => {
    const i = pairings.indexOf('{section("name", list.names)}');
    expect(i).toBeGreaterThan(-1);
    expect(pairings.indexOf("<PairingsColumns files={list.files} removed={colDrafts} editor={editor}")).toBeGreaterThan(i);
  });
  it("Remove/Undo only marks the row; the footer and Save count both kinds of change", () => {
    const rm = body(pairings, "function removeColumn(", "\n  }\n");
    expect(rm).toContain("if (!list?.mayEdit || saving) return;");
    expect(rm).toContain("setColDrafts(columnDraftAfter(colDraftsRef.current, fileId, r, on));");
    expect(rm).not.toContain("fetch(");
    expect(pairings).toContain("const pending = drafts.size + colDrafts.size;");
    expect(pairings).toContain("disabled={saving || pending === 0}");
    expect(pairings).toContain("footText(pending)");
  });
  it("Save: a Remove goes to the new route with the changes (never /pairings); the column ledger is settled like the other", () => {
    const s = save();
    expect(s).toContain("const colToken = colLedger.current.start(cols);");
    expect(s.indexOf("colLedger.current.start(")).toBeLessThan(s.indexOf("await fetch("));
    const caught = s.slice(s.indexOf("} catch {"), s.indexOf("// Settled whatever"));
    expect(caught.indexOf('colLedger.current.settle(colToken, "unknown");')).toBeGreaterThan(-1);
    expect(caught.indexOf('colLedger.current.settle(colToken, "unknown");')).toBeLessThan(caught.indexOf("if (my !== seq.current"));
    const reply = s.slice(s.indexOf("// Settled whatever"));
    expect(reply.indexOf("colLedger.current.settle(colToken, replyOutcome(res, b, PAIRINGS_REFUSED_STATUSES));")).toBeGreaterThan(reply.indexOf("await settleReply("));
    expect(reply.indexOf("colLedger.current.settle(colToken, replyOutcome(")).toBeLessThan(reply.indexOf("if (my !== seq.current"));
    // A 409 naming columns: reload, drop those Removes, mark the rows.
    expect(reply).toContain('r?.kind === "column" && typeof r.id === "string" ? [r.id] : []');
    expect(reply).toContain("await load(stale.map((x) => draftKey(x.kind, x.normalized)), staleCols);");
    expect(s).toContain("if (res.status === 404 || res.status === 405) { setSaveError(PAIRINGS_OLD_SERVER_SAVE); return; }");
  });
  it("every load reconciles the Removes with the rows it shows (gone: saved; moved: dropped and marked)", () => {
    const l = load();
    expect(l).toContain("for (const id of staleColumns) keptCols.delete(id);");
    expect(l).toContain("const fixedCols = reconcileColumnDrafts(keptCols, (b as List).files);");
    expect(l).toContain("setColDrafts(fixedCols.drafts);");
    expect(l).toContain("...[...staleColumns, ...fixedCols.stale].map(columnNoteKey)");
  });
  it("review #7416 W2: the Import dialog forgets its own answers for removed columns and reviews again", () => {
    const f = body(dialog, "const forgetAfterPairings = ", "\n  };");
    expect(f).toContain("invalidate();");
    expect(f).toContain("forgetAfterPairingsClose({ codes, names, columns, dateCols }, kept, changed, removed)");
    expect(dialog).toContain("if (changed.length || removed.length) forgetAfterPairings(changed, removed);");
  });
  it("review #7420 W2: every load and a 409's columns feed the column ledger, before the Save settles", () => {
    expect(load()).toContain("colLedger.current.seen((b as List).files);");
    expect(load().indexOf("colLedger.current.seen(")).toBeLessThan(load().indexOf("reconcileColumnDrafts("));
    const reply = save().slice(save().indexOf("// Settled whatever"));
    expect(reply.indexOf("colLedger.current.changedElsewhere(staleCols);")).toBeGreaterThan(-1);
    expect(reply.indexOf("colLedger.current.changedElsewhere(staleCols);")).toBeLessThan(reply.indexOf("colLedger.current.settle(colToken"));
    expect(reply.indexOf("colLedger.current.settle(colToken")).toBeLessThan(reply.indexOf("if (my !== seq.current"));
  });
});
