import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ExportDialog } from "../export-dialog";
import { getReadyText, requestGetPrepare, GET_KEY_HINT, GET_OLDER_SERVER } from "@/lib/export-original";

// Card #1029 S3: Export (original layout) offers "Prepare for Get from YoSched" only for the very workbook the
// person's spreadsheet sent. The reply's handling is unit-tested; the dialog's wiring is pinned by its source.

const dialog = readFileSync(join(__dirname, "../../..", "src/app/export-dialog.tsx"), "utf8");
const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const OK = { ok: true, exportId: "e1", cells: 3, fileName: "Rota 2027.xlsx", expiresAt: "2027-01-04T15:30:00.000Z", getKey: true };

describe("card #1029 S3: the prepare request", () => {
  it("posts the form to the prepare route and reads its reply", async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const form = new FormData();
    const r = await requestGetPrepare(async (url, init) => { seen = { url, init }; return json(200, OK)(); }, form);
    expect(r).toEqual(OK);
    expect(seen!.url).toBe("/api/schedule/merge/connector-writes");
    expect(seen!.init?.method).toBe("POST");
    expect(seen!.init?.body).toBe(form);
  });
  it("a 404 is a server from before the route: Reload the page", async () => {
    const r = await requestGetPrepare(async () => new Response("<html>Not found</html>", { status: 404 }), new FormData());
    expect(r).toEqual({ ok: false, message: GET_OLDER_SERVER });
    expect(GET_OLDER_SERVER).toMatch(/Reload the page/);
  });
  it("a refusal shows the server's own text; a reply without its fields is refused", async () => {
    expect(await requestGetPrepare(json(409, { error: "This is not the workbook your spreadsheet last sent." }), new FormData()))
      .toEqual({ ok: false, message: "This is not the workbook your spreadsheet last sent." });
    expect((await requestGetPrepare(json(500, null), new FormData())).ok).toBe(false);
    for (const k of ["exportId", "cells", "fileName", "expiresAt", "getKey"]) {
      const b: Record<string, unknown> = { ...OK };
      delete b[k];
      expect(await requestGetPrepare(json(200, b), new FormData()), k).toEqual({ ok: false, message: GET_OLDER_SERVER });
    }
  });
  it("the ready text: the count, the file, the time (24-hour, the app's zone); the hint only without a Get key", () => {
    const a = getReadyText({ ...OK, ok: true }, "UTC");
    expect(a.text).toBe("Ready: 3 cells for Rota 2027.xlsx. In Excel run YoSchedGetFromYoSched before 15:30 UTC.");
    expect(a.hint).toBeNull();
    const b = getReadyText({ ...OK, ok: true, cells: 1, getKey: false }, "UTC");
    expect(b.text).toMatch(/^Ready: 1 cell for /);
    expect(b.hint).toBe(GET_KEY_HINT);
    expect(GET_KEY_HINT).toMatch(/Import\/Export › Connect/);
  });
});

describe("card #1029 S3: the dialog's wiring", () => {
  it("the button needs the original layout AND the workbook's sha256 = the sent workbook's; its enablement includes Export's", () => {
    expect(dialog).toContain("const isSentWorkbook = !!sent && !!wbBlob && wbSha?.blob === wbBlob && wbSha.sha === sent.sha256;");
    expect(dialog).toContain("const canPrepareGet = canExport && original && isSentWorkbook;");
    expect(dialog).toMatch(/\{original && isSentWorkbook && \(\s*<button type="button" data-export-prepare-get onClick=\{onPrepareGet\} disabled=\{!canPrepareGet\}/);
    // The same form as the original layout's export, read at the click, after the versions are saved.
    const body = dialog.slice(dialog.indexOf("const onPrepareGet"), dialog.indexOf("const tone ="));
    expect(body).toContain("originalForm({ held: useHeld ? heldWorkbook!.form() : null, file: useHeld ? null : picked?.file ?? null, fileId, dates })");
    expect(body.indexOf("await prepare(runScope)")).toBeLessThan(body.indexOf("requestGetPrepare("));
    expect(body).toContain("if (stale()) return;");
  });
  it("first paint: no sent workbook known yet → no Prepare button", () => {
    const held = { form: () => { const f = new FormData(); f.set("fileId", "file-1"); f.set("file", new Blob(["x"]), "Shared.xlsx"); return f; }, label: "Shared.xlsx" };
    const html = renderToStaticMarkup(createElement(ExportDialog, {
      yearChoices: [2026], currentMonth: { year: 2026, month: 0 },
      templates: { year: "Schedule {year}", month: "Schedule {month} {year}", range: "Schedule {from} to {to}" },
      prepare: async () => ({ ok: false as const, message: "" }), onClose: () => {},
      canEdit: true, startLayout: "original", heldWorkbook: held,
    } as never));
    expect(html).toContain("data-export-workbook");
    expect(html).not.toContain("data-export-prepare-get");
  });
});
