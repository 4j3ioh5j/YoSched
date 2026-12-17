import { describe, it, expect, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Card #1030 slice 1: the owner (2026-12-17) — "import" (into YoSched) and "export" (from YoSched), never
// upload/download; Merge with a file is Import; the Import/Export menu is Print · Import · Export · Connect;
// the FM toggle is FC (File changes). Text only: routes, data-* names, settings keys and the #file-merge
// anchor stay.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Props = { liveMode: boolean; canEdit: boolean; onPrint: () => void; onImport: () => void; onExport: () => void; onConnect: () => void };
async function menu() {
  const m = await import("@/app/import-export-menu");
  return m.ImportExportMenuItems as (p: Props) => ReactElement;
}
function buttons(node: ReactNode): ReactElement<{ onClick?: () => void; disabled?: boolean; title?: string; children?: ReactNode }>[] {
  const out: ReactElement<{ onClick?: () => void; disabled?: boolean; title?: string; children?: ReactNode }>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    const el = n as ReactElement<{ children?: ReactNode; role?: string }>;
    if (el.type === "button" && el.props.role === "menuitem") out.push(el as never);
    walk(el.props.children);
  };
  walk(node);
  return out;
}
const text = (n: ReactNode): string => (Array.isArray(n) ? n.map(text).join("") : typeof n === "string" ? n : isValidElement(n) ? text((n.props as { children?: ReactNode }).children) : "");

describe("card #1030 S1: the Import/Export menu reads Print · Import… · Export… · Connect…", () => {
  it("renders the four items in that order, each a menu item", async () => {
    const Items = await menu();
    const html = renderToStaticMarkup(createElement(Items, { liveMode: false, canEdit: true, onPrint() {}, onImport() {}, onExport() {}, onConnect() {} }));
    const labels = [...html.matchAll(/<button[^>]*role="menuitem"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
    expect(labels).toEqual(["Print", "Import…", "Export…", "Connect…"]);
  });

  it("each item runs the same handler as before, and keeps its Live and permission rules", async () => {
    const Items = await menu();
    const h = { onPrint: vi.fn(), onImport: vi.fn(), onExport: vi.fn(), onConnect: vi.fn() };
    const b = buttons(Items({ liveMode: false, canEdit: true, ...h }));
    expect(b.map((x) => text(x.props.children))).toEqual(["Print", "Import…", "Export…", "Connect…"]);
    b.forEach((x) => x.props.onClick?.());
    for (const f of Object.values(h)) expect(f).toHaveBeenCalledTimes(1);
    const live = buttons(Items({ liveMode: true, canEdit: true, ...h }));
    expect(live.map((x) => !!x.props.disabled)).toEqual([false, true, true, false]);
    expect(live[1].props.title).toBe("Exit Live to import a file");
    expect(live[2].props.title).toBe("Exit Live to export the saved schedule");
    const viewer = buttons(Items({ liveMode: false, canEdit: false, ...h }));
    expect(viewer.map((x) => !!x.props.disabled)).toEqual([false, true, false, true]);
  });

  it("the grid uses it with its old handlers, and the button's title names the four", () => {
    const grid = read("src/app/schedule-grid.tsx");
    expect(grid).toMatch(/<ImportExportMenuItems liveMode=\{liveMode\} canEdit=\{canEdit\} onPrint=\{\(\) => void printMonth\(\)\} onImport=\{\(\) => setShowMerge\(true\)\} onExport=\{\(\) => setExportMonth\(\{ year: viewYear, month: viewMonth \}\)\} onConnect=\{\(\) => setShowConnector\(true\)\} \/>/);
    expect(grid).toContain('title="Print, import, export, or connect a spreadsheet"');
  });
});

describe("card #1030 S1: FM is FC (File changes)", () => {
  const grid = read("src/app/schedule-grid.tsx");
  it("the toolbar toggle reads FC with the new title, and the compact marker FC {n}", () => {
    expect(grid).toMatch(/>\s*FC\s*\{\/\* Card #993/);
    expect(grid).not.toMatch(/>\s*FM\s*\{\/\*/);
    expect(grid).toContain('"File changes (FC): show or hide changes from an imported file (Import → Show on the schedule)"');
    expect(grid).toContain("`FC ${p.keys.length}`");
    expect(grid).toContain("Hide the file changes (FC off).");
    expect(grid).toContain("Turn FC off and on to try again.");
  });
});

// Every visible sentence of the feature: string literals and JSX text holding a space, comments stripped.
const FEATURE = [
  "src/app/merge-file-dialog.tsx", "src/app/fm-more-menu.tsx", "src/app/merge-history.tsx", "src/app/merge-discrepancies-dialog.tsx",
  "src/app/merge-pairings-dialog.tsx", "src/app/merge-list-panel.tsx", "src/app/merge-more-menu.tsx", "src/app/file-change-panel-dialog.tsx",
  "src/app/schedule-approval-bar.tsx", "src/app/connector-dialog.tsx", "src/app/export-dialog.tsx", "src/app/import-export-menu.tsx",
  "src/app/settings/file-merge-section.tsx", "src/lib/xlsx-patch.ts", "src/lib/save-export.ts", "src/lib/connector-macro.ts",
  "src/lib/connector-key.ts", "src/lib/file-change-decide.ts", "src/lib/file-change-marks.ts", "src/lib/file-merge-list.ts",
  "src/lib/approval-bar.ts", "src/lib/sent-file-client.ts",
];
const tree = (dir: string, keep: (f: string) => boolean): string[] => readdirSync(join(ROOT, dir)).flatMap((n) => {
  const p = join(dir, n);
  if (n === "__tests__") return [];
  return statSync(join(ROOT, p)).isDirectory() ? tree(p, keep) : keep(p) ? [p] : [];
});
const FILES = [
  ...FEATURE,
  ...tree("src/lib", (p) => /\/merge-[^/]+\.ts$/.test(p)),
  ...tree("src/app/api/schedule/merge", (p) => p.endsWith(".ts")),
  ...tree("src/app/api/connector", (p) => p.endsWith(".ts")),
  ...tree("src/app/api/settings/file-merge", (p) => p.endsWith(".ts")),
].map((p) => relative(ROOT, join(ROOT, p)));

function sentences(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
  const out: string[] = [];
  for (const m of code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|>([^<>{}]*[A-Za-z][^<>{}]*)</g)) {
    const s = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (m[4] !== undefined && /[|;=]/.test(s)) continue; // a TypeScript generic (Readonly<…> | null), not JSX text
    if (/\s/.test(s) && /[A-Za-z]{2}/.test(s) && !/^(import|export) /.test(s)) out.push(s);
  }
  return out;
}

// Slice 2 deletes Import's own export (the merged download, Mark as saved, its preview and size errors):
// these stay until then. Each entry must still exist, so the list can't outlive its strings.
const S2: Record<string, string[]> = {
  "src/app/merge-file-dialog.tsx": ["merged schedule", "The merged file could not be made.", "Mark the merged file downloaded", "Marked as saved:", "Download the merged file", "Downloads not marked as saved", "If the download did not start:", "Merged files downloaded for this file", "The merged file holds YoSched", "Downloading does not record"],
  "src/app/schedule-grid.tsx": ["merged schedule", "The merged file could not be made", "Making the merged file…", "Download the merged file", "Open Import and choose the file to download it", "The merged file will get", "what the file will change. Show it again from Import"],
  "src/app/settings/file-merge-section.tsx": ["The merged file"],
  "src/lib/merge-confirm.ts": ["That download"],
  "src/lib/merge-preview-text.ts": ["The merged file will be the same as your file.", "The download is a new file"],
  "src/lib/merge-export-run.ts": ["The merged file"],
  "src/lib/merge-export.ts": ["The merged file", "A month of the merged file"],
  "src/lib/merge-original.ts": ["The merged file could not be read back"],
  "src/lib/merge-settings.ts": ["{original} merged {date}", "The days merged files are kept", "so each merged file gets its own name"],
  "src/lib/merge-file-name.ts": ["{original} merged {date}", "your download", "merged before"],
};
const BAD = /\b(merg(e|ed|es|ing)|upload(s|ed|ing)?|download(s|ed|ing)?)\b|\bFM\b/i;

describe("card #1030 S1: no merge / upload / download / FM in the feature's visible text", () => {
  it("every sentence of the feature says import/export (or is a slice-2 string)", () => {
    const left: string[] = [];
    for (const f of FILES) for (const s of sentences(read(f))) {
      if (!BAD.test(s.replace(/merged cells|Downloads folder/g, ""))) continue; // Excel's "merged cells" and the computer's "Downloads folder" are names
      if ((S2[f] ?? []).some((a) => s.includes(a))) continue;
      left.push(`${f}: ${s.slice(0, 140)}`);
    }
    expect(left).toEqual([]);
  });

  it("the grid's visible feature text says Import and FC", () => {
    const grid = read("src/app/schedule-grid.tsx");
    for (const old of ["Merge with a file", "Merge history and Undo", "File merge (FM)", "Print, export or merge with a file", "Exit Live to merge with a file", "Turn FM off", "(FM off)"]) expect(grid, old).not.toContain(old);
  });

  it("the slice-2 allow-list names only strings that still exist", () => {
    const grid = read("src/app/schedule-grid.tsx");
    for (const [f, list] of Object.entries(S2)) for (const a of list) expect(f === "src/app/schedule-grid.tsx" ? grid : read(f), `${f}: ${a}`).toContain(a);
  });
});

describe("card #1030 S1: server refusals and the macro say import", () => {
  it("one shared permission refusal, worded for import, used by every gate", async () => {
    const { MERGE_DENIED } = await import("@/lib/merge-access");
    expect(MERGE_DENIED).toBe("You don't have permission to import a file into the schedule.");
    for (const f of ["src/lib/merge-access.ts", "src/lib/merge-form.ts", "src/lib/connector-key.ts", "src/app/api/schedule/merge/start/route.ts", "src/app/api/schedule/merge/sent-file/route.ts", "src/app/api/schedule/merge/connector-keys/route.ts"]) {
      const s = read(f);
      expect(s, f).not.toContain("permission to merge");
      expect(s, f).toMatch(/MERGE_DENIED/);
    }
  });

  it("the generated macro sends people to Import and Import/Export > Connect, in ASCII", async () => {
    const { connectorMacro } = await import("@/lib/connector-macro");
    const bas = connectorMacro("https://devbox-1.example/yosched/acme/icu");
    expect(bas).not.toMatch(/Merge with a file/);
    expect(bas).toContain("Import/Export > Connect");
    expect(bas).toMatch(/open Import and choose Use it/);
    expect(/^[\x00-\x7f]*$/.test(bas)).toBe(true);
  });
});
