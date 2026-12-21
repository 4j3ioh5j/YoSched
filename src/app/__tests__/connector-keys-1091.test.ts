import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KeysTable, keyStateText, splitKeys, type KeyRowView } from "../connector-keys-list";
import { parseKeyList } from "../connector-dialog";

// Card #1091 (owner, 2026-12-21; PLAN APPROVED #7890): working keys first, stopped ones behind a link; a Blocked
// state says why; the dialog lists only the person's own keys; Settings › File Import in six panels.

const root = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const key = (id: string, state: KeyRowView["state"], o: Partial<KeyRowView> = {}): KeyRowView => ({
  id, name: `Key ${id}`, createdAt: "2027-01-01T00:00:00Z", expiresAt: "2027-02-01T00:00:00Z", lastUsedAt: null, state,
  mine: true, owner: "Person One", scope: "send", blockedBy: null, ...o,
});
const html = (keys: KeyRowView[], showPerson = false) =>
  renderToStaticMarkup(createElement(KeysTable, { keys, showPerson, busy: false, onRevoke: () => {} }));
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("card #1091: the key table", () => {
  it("shows working keys only, with 'Show N stopped keys' for the rest", () => {
    const h = html([key("a", "active"), key("b", "revoked"), key("c", "expired"), key("d", "ended")]);
    expect(h).toContain('data-key-row="a"');
    for (const id of ["b", "c", "d"]) expect(h).not.toContain(`data-key-row="${id}"`);
    expect(text(h)).toContain("Show 3 stopped keys");
    expect(text(html([key("a", "active"), key("b", "revoked")]))).toContain("Show 1 stopped key");
    expect(text(html([key("a", "active"), key("b", "revoked")]))).not.toContain("Show 1 stopped keys");
  });
  it("no stopped keys: no link; no keys at all: 'No keys yet.'; only stopped ones: 'No working keys.' and the link", () => {
    expect(html([key("a", "active")])).not.toContain("data-keys-toggle-stopped");
    expect(text(html([]))).toBe("No keys yet.");
    const only = html([key("b", "revoked"), key("c", "ended")]);
    expect(text(only)).toContain("No working keys.");
    expect(only).not.toContain("<table");
    expect(text(only)).toContain("Show 2 stopped keys");
  });
  it("the toggle flips between showing and hiding the stopped keys (the stopped rows follow the working ones)", () => {
    const src = read("src/app/connector-keys-list.tsx");
    expect(src).toContain("const rows = showStopped ? [...working, ...stopped] : working;");
    expect(src).toContain('{showStopped ? "Hide stopped keys" : `Show ${stopped.length} stopped key${stopped.length === 1 ? "" : "s"}`}');
    expect(splitKeys([key("a", "ended"), key("b", "active"), key("c", "revoked")])).toEqual({ working: [key("b", "active")], stopped: [key("a", "ended"), key("c", "revoked")] });
  });
  it("a Person column only for the admin list; Revoke on every key not already revoked", () => {
    expect(html([key("a", "active")])).not.toContain(">Person<");
    expect(html([key("a", "active")], true)).toContain(">Person<");
    expect(text(html([key("a", "active")], true))).toContain("Person One");
    const src = read("src/app/connector-keys-list.tsx");
    expect(src).toContain('{k.state !== "revoked" && (');
  });
  it("review #7890: a working key a call would refuse says Blocked and why; stopped keys keep their own text", () => {
    expect(keyStateText({ state: "active", blockedBy: null })).toBe("Works");
    expect(keyStateText({ state: "active" })).toBe("Works");
    expect(keyStateText({ state: "active", blockedBy: "connector-off" })).toBe("Blocked: the connector is turned off");
    expect(keyStateText({ state: "active", blockedBy: "no-permission" })).toBe("Blocked: this person may not import");
    expect(keyStateText({ state: "active", blockedBy: "must-change-password" })).toBe("Blocked: the password must be changed first");
    expect(keyStateText({ state: "active", blockedBy: "totp-setup" })).toBe("Blocked: two-factor sign-in must be set up first");
    expect(keyStateText({ state: "revoked", blockedBy: "connector-off" })).toBe("Revoked");
    expect(text(html([key("a", "active", { blockedBy: "connector-off" })]))).toContain("Blocked: the connector is turned off");
  });
});

describe("card #1091: the Connect dialog", () => {
  it("keeps only the person's own keys (an older server sends an admin everyone's)", () => {
    const l = parseKeyList({ maxDays: 90, canManageAll: true, keys: [key("a", "active"), key("b", "active", { mine: false, owner: "Other" }), { ...key("c", "active"), mine: undefined }] })!;
    expect(l.keys.map((k) => k.id)).toEqual(["a"]);
  });
  it("isAdmin and settingsView are read strictly (an older server sends neither: no hint, no admin list)", () => {
    expect(parseKeyList({ maxDays: 90, keys: [] })).toMatchObject({ isAdmin: false, settingsView: false });
    expect(parseKeyList({ maxDays: 90, keys: [], isAdmin: true, settingsView: true })).toMatchObject({ isAdmin: true, settingsView: true });
    expect(parseKeyList({ maxDays: 90, keys: [], isAdmin: "yes" })).toMatchObject({ isAdmin: false });
  });
  it("uses the shared table without a Person column; points an admin to Settings, or shows everyone's keys when Settings is closed to them", () => {
    const src = read("src/app/connector-dialog.tsx");
    expect(src).toContain("<KeysTable keys={list.keys} showPerson={false} busy={busy} onRevoke={(k) => void revoke(k)} />");
    expect(src).not.toContain("<th className=\"p-1 text-left font-normal\">Person</th>");
    expect(src).toContain("{list.isAdmin && (list.settingsView");
    expect(src).toContain("Everyone&apos;s keys are in Settings › File Import.");
    expect(src).toContain(": <AdminKeysToggle refresh={ownChanged} onChanged={() => void load()} />)}");
    expect(src).toMatch(/function AdminKeysToggle\(\{ refresh, onChanged \}[\s\S]*\{open && <AdminKeysList refresh=\{refresh\} onChanged=\{onChanged\} \/>\}/);
    expect(src).not.toContain("of ${k.owner}");
  });
});

describe("card #1091: the all-keys list", () => {
  const src = read("src/app/connector-keys-list.tsx");
  it("reads /api/settings/connector-keys; a 403 shows nothing; a late answer never lands after unmount or a newer load", () => {
    expect(src).toContain('fetch("/api/settings/connector-keys", { cache: "no-store" })');
    expect(src).toContain("if (r.status === 403) { setForbidden(true); return; }");
    expect(src).toContain("if (forbidden) return null;");
    expect(src).toContain("if (!mounted.current || my !== seq.current) return;");
    expect(src).toContain("return () => { mounted.current = false; seq.current++; };");
  });
  it("revokes through the admin route, naming the key and its person, then reloads", () => {
    expect(src).toContain("Revoke the key \"${k.name}\" of ${k.owner}?");
    expect(src).toContain('fetch(`/api/settings/connector-keys?id=${encodeURIComponent(k.id)}`, { method: "DELETE" })');
    expect(src).toMatch(/async function revoke[\s\S]*await load\(\);/);
    // A refused revoke's reason is set after the reload (which clears old errors), so it stays on screen.
    expect(src).toMatch(/await load\(\);\s*\n\s*if \(mounted\.current && !r\.ok && r\.status !== 404\) setError/);
  });
  it("review #7894: the dialog's two lists reload each other, so they never disagree about one key", () => {
    // everyone's keys reload when `refresh` changes, and tell the page after a revoke there
    expect(src).toContain("useEffect(() => { void load(); }, [load, refresh]);");
    expect(src).toMatch(/async function revoke[\s\S]*await load\(\);[\s\S]*if \(mounted\.current\) onChanged\?\.\(\);/);
    // the dialog bumps `refresh` after its own make and revoke
    const dialog = read("src/app/connector-dialog.tsx");
    const create = dialog.slice(dialog.indexOf("async function create()"), dialog.indexOf("async function revoke("));
    const revoke = dialog.slice(dialog.indexOf("async function revoke("), dialog.indexOf("function downloadMacro()"));
    expect(create).toContain("void load(); setOwnChanged((n) => n + 1);");
    expect(revoke).toContain("void load(); setOwnChanged((n) => n + 1);");
  });
  it("its heading shows only once keys or an error arrived (nothing for a non-admin)", () => {
    expect(src).toContain("{(keys || error) && header}");
  });
});

describe("card #1091: Settings › File Import in panels", () => {
  const src = read("src/app/settings/file-merge-section.tsx");
  const at = (s: string) => { const i = src.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
  it("six panels, in order, in Settings' own panel and sub-header styles", () => {
    const titles = ["Starting an import", "Reading the file", "Export and rules", "Spreadsheet connector", "Limits and keeping", "Files and names"];
    const pos = titles.map((t) => at(`<section data-file-import-panel="${t}" className={PANEL}>`));
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(src.match(/<section data-file-import-panel=/g)?.length).toBe(6);
    expect(src).toContain('const PANEL = "bg-slate-900/40 border border-slate-700/40 rounded-lg p-4";');
    expect(src).toContain('const PANEL_TITLE = "text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-2";');
    expect(read("src/app/settings/settings-page.tsx")).toContain("text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-2");
    expect(read("src/app/settings/settings-page.tsx")).toContain("bg-slate-900/40 border border-slate-700/40 rounded-lg");
  });
  it("every setting is still there, each in its panel; Save comes after Limits and keeping and before Files and names", () => {
    const panels: [string, string[]][] = [
      ["Starting an import", ['row("The range an import starts with"', 'number("rangeDays")', "PICK_FIELDS.map"]],
      ["Reading the file", ['row("Match a person\'s column by"', 'row("Date column headers"', 'row("Day column"', 'row("Day column headers"', 'row("Date formats the file may use"', 'row("Sheet names"', 'number("headerSearchRows")', 'row("Between names"', "dedicated.map", "draft.askListNames"]],
      ["Export and rules", ['row("Blank cells in the file"', 'row("New file name"', 'row("An import that breaks a hard rule"', 'row("File values on the schedule"', 'row("Who may import"']],
      ["Spreadsheet connector", ["draft.connectorEnabled", 'number("connectorKeyDays"', 'number("connectorFileHours"', 'number("connectorGetKeyDays"', 'number("connectorWritesMinutes"', "<AdminKeysList header="]],
      ["Limits and keeping", ["maxUploadMb", "maxUnzippedMb", "maxSheets", "maxRows", "maxCells", "historyDays", "fileDays"].map((k) => `number("${k}")`)],
      ["Files and names", ["<FilesBlock ", "<LayoutsBlock ", "<AliasesBlock ", "<CodeAliasesBlock "]],
    ];
    const starts = panels.map(([t]) => at(`data-file-import-panel="${t}"`));
    panels.forEach(([, items], i) => {
      const end = i + 1 < starts.length ? starts[i + 1] : src.length;
      for (const item of items) { const p = at(item); expect(p > starts[i] && p < end, item).toBe(true); }
    });
    const save = at("data-file-import-save");
    expect(save > starts[4] && save < starts[5]).toBe(true);
    expect(src).toContain("Saves the settings above.");
  });
  it("review #7894: every heading Settings search found before #1091 is still an element it indexes", () => {
    const sel = read("src/app/settings/settings-search.tsx").match(/const CONTROL_SELECTOR = "([^"]+)"/)?.[1] ?? "";
    const tags = new Set(sel.split(",").map((x) => x.trim()).filter((x) => /^h\d$/.test(x)));
    expect(tags.size).toBeGreaterThan(0);
    const headings = new Map<string, string>();
    for (const m of src.matchAll(/<(h\d) className=\{[A-Z_0-9]+\}>([^<]+)<\/h\d>/g)) headings.set(m[2].replace(/&apos;/g, "'"), m[1]);
    // the h3 headings of File Import before #1091 (src/app/settings/file-merge-section.tsx at 0.766.0)
    for (const h of ["Date range", "What each difference starts as", "Reading the file", "Columns imported",
      "Export in the original file's layout", "Rules and access", "Spreadsheet connector", "Limits and keeping",
      "Files", "Saved column layouts", "Other names in a person's column header", "Other codes for a shift"]) {
      expect(headings.get(h), h).toBeDefined();
      expect(tags.has(headings.get(h)!), `${h} is a <${headings.get(h)}>`).toBe(true);
    }
    expect(src).not.toContain("<h4");
  });
  it("no tabs or folding: everything stays rendered, so Settings search still finds it", () => {
    expect(src).not.toMatch(/<details|hidden=|display:\s*none|className="hidden/);
  });
});
