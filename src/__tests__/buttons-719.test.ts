// Card #719 slice 3: every action across the app looks like a button, is clearly labeled, and sits with
// space beside its neighbors. This walks the source of every page (the TypeScript syntax tree, no browser)
// and fails on a <button> that looks like plain text, a symbol-only button with no label, a download link
// styled as text, or a row of buttons with no gap between them.
import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");

type Finding = { file: string; line: number; text: string };
type Scan = {
  files: number;
  buttons: number;
  plain: (Finding & { opening: string })[];
  unlabeledIcons: Finding[];
  textDownloads: Finding[];
  noGap: Finding[];
};

/** A class list draws a box when it has a rounded corner and a border or a background (not only on hover). */
function boxed(cls: string): boolean {
  const tokens = cls.split(/[\s"'`{}()?,]+/).filter(Boolean);
  const rounded = tokens.some((t) => t.startsWith("rounded"));
  const edge = tokens.some((t) => t === "border" || /^border-(?!b$|t$|l$|r$)/.test(t) || t.startsWith("bg-"));
  return rounded && edge;
}

function scanSources(sources: { name: string; text: string }[]): Scan {
  const out: Scan = { files: 0, buttons: 0, plain: [], unlabeledIcons: [], textDownloads: [], noGap: [] };
  for (const { name, text } of sources) {
    out.files++;
    const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const consts = new Map<string, string>();
    const collect = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer
        && (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer) || ts.isTemplateExpression(n.initializer))) {
        consts.set(n.name.text, n.initializer.getText(sf));
      }
      ts.forEachChild(n, collect);
    };
    collect(sf);
    const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const attrOf = (o: ts.JsxOpeningLikeElement, nm: string) =>
      o.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === nm);
    const classText = (o: ts.JsxOpeningLikeElement): string | null => {
      const a = attrOf(o, "className");
      if (!a || !a.initializer) return null;
      if (ts.isStringLiteral(a.initializer)) return a.initializer.text;
      const e = ts.isJsxExpression(a.initializer) ? a.initializer.expression : undefined;
      if (!e) return null;
      if (ts.isIdentifier(e)) return consts.get(e.text) ?? null;
      // `${BTN} bg-blue-600`: read a same-file constant where the template uses it.
      return e.getText(sf).replace(/\$\{\s*([A-Za-z_]\w*)\s*\}/g, (m, id: string) => consts.get(id) ?? m);
    };
    const isButtonLook = (o: ts.JsxOpeningLikeElement) => {
      const c = classText(o);
      if (c !== null && (c.includes("buttonClass(") || boxed(c))) return true;
      // An item of a drop-down menu: the menu is the box, its items are rows.
      const role = attrOf(o, "role")?.initializer;
      if (role && ts.isStringLiteral(role) && /^menuitem/.test(role.text)) return true;
      // A colored chip (a shift's own color, set inline) with rounded corners.
      const style = attrOf(o, "style")?.initializer?.getText(sf) ?? "";
      if (c !== null && /\bbackground(Color)?\s*:/.test(style) && c.split(/[\s"'`{}()?,]+/).some((t) => t.startsWith("rounded"))) return true;
      // One segment of a segmented control: the group around it draws the box.
      let up: ts.Node | undefined = o.parent?.parent;
      while (up && !ts.isJsxElement(up)) up = up.parent;
      const g = up ? classText(up.openingElement) : null;
      // (a segmented group clips its segments to its rounded box: overflow-hidden; a bordered panel does not)
      return g !== null && boxed(g) && /(^|\s)(inline-)?flex(\s|$)/.test(g) && /(^|\s)overflow-hidden(\s|$)/.test(g);
    };
    // The words a button shows: its static text; a child expression it can't read counts as words.
    const labelOf = (el: ts.JsxElement | ts.JsxSelfClosingElement): { text: string; dynamic: boolean } => {
      if (ts.isJsxSelfClosingElement(el)) return { text: "", dynamic: false };
      let t = ""; let dynamic = false;
      const walk = (c: ts.JsxChild) => {
        if (ts.isJsxText(c)) t += c.text;
        else if (ts.isJsxExpression(c)) {
          if (!c.expression) return;
          let e: ts.Expression = c.expression;
          while (ts.isParenthesizedExpression(e)) e = e.expression;
          const lit = (x: ts.Expression): string | null => {
            while (ts.isParenthesizedExpression(x)) x = x.expression;
            if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return x.text;
            if (ts.isConditionalExpression(x)) { const a = lit(x.whenTrue), b = lit(x.whenFalse); return a !== null && b !== null ? `${a} ${b}` : null; }
            return null;
          };
          const v = lit(e); // `{open ? "▲" : "▼"}` reads as its two symbols
          if (v !== null) t += v;
          else dynamic = true;
        } else if (ts.isJsxElement(c)) c.children.forEach(walk);
        else if (ts.isJsxFragment(c)) c.children.forEach(walk);
      };
      el.children.forEach(walk);
      return { text: t.replace(/\s+/g, " ").trim(), dynamic };
    };
    const isButtonEl = (n: ts.Node): boolean => {
      const o = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
      return !!o && ["button", "Button"].includes(o.tagName.getText(sf));
    };
    // A child that is a button, directly or as `{cond && <button/>}` / `{c ? <button/> : …}`.
    const childButtons = (c: ts.JsxChild): number => {
      if (isButtonEl(c)) return 1;
      if (ts.isJsxExpression(c) && c.expression) {
        let e: ts.Expression = c.expression;
        while (ts.isParenthesizedExpression(e)) e = e.expression;
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          let r: ts.Expression = e.right; while (ts.isParenthesizedExpression(r)) r = r.expression;
          return isButtonEl(r) ? 1 : 0;
        }
        if (ts.isConditionalExpression(e)) {
          const unwrap = (x: ts.Expression) => { while (ts.isParenthesizedExpression(x)) x = x.expression; return x; };
          return isButtonEl(unwrap(e.whenTrue)) || isButtonEl(unwrap(e.whenFalse)) ? 1 : 0;
        }
      }
      return 0;
    };
    const visit = (n: ts.Node) => {
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const o = ts.isJsxElement(n) ? n.openingElement : n;
        const tag = o.tagName.getText(sf);
        if (tag === "button" || tag === "Button") {
          if (tag === "button") out.buttons++;
          const label = labelOf(n);
          // An attribute with no value or an empty string says nothing.
          const said = (nm: string) => {
            const a = attrOf(o, nm);
            if (!a || !a.initializer) return null;
            if (ts.isStringLiteral(a.initializer)) return a.initializer.text.trim() ? a : null;
            const x = ts.isJsxExpression(a.initializer) ? a.initializer.expression : undefined;
            if (!x) return null;
            if ((ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) && !x.text.trim()) return null;
            return a;
          };
          const title = said("title");
          const aria = said("aria-label");
          const shown = label.text || (title?.initializer && ts.isStringLiteral(title.initializer) ? title.initializer.text : "");
          if (tag === "button" && !isButtonLook(o)) out.plain.push({ file: name, line: line(n), text: shown, opening: o.getText(sf) });
          if (!label.dynamic && !/\p{L}/u.test(label.text) && (!aria || !title)) {
            out.unlabeledIcons.push({ file: name, line: line(n), text: label.text });
          }
        }
        if (tag === "a" && attrOf(o, "download") && !(classText(o) ?? "").includes("buttonClass(")) {
          out.textDownloads.push({ file: name, line: line(n), text: labelOf(n).text });
        }
        if (ts.isJsxElement(n) && /^[a-z]/.test(tag)) {
          const count = n.children.reduce((s, c) => s + childButtons(c), 0);
          const c = classText(o) ?? "";
          // gap-* spaces children only in a flex or grid box; space-x/space-y work in any box.
          const tokens = c.split(/[\s"'`{}()?,]+/);
          const spaced = tokens.some((t) => /^space-[xy]-/.test(t))
            || (tokens.some((t) => /^gap-/.test(t)) && tokens.some((t) => /^(inline-)?(flex|grid)$/.test(t)));
          const menu = /^"menu"$/.test(attrOf(o, "role")?.initializer?.getText(sf) ?? ""); // a menu's rows touch
          if (count >= 2 && !spaced && !menu) out.noGap.push({ file: name, line: line(n), text: tag });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

// Buttons that stay unboxed on purpose; each must match exactly one plain button in its file.
const EXCEPTIONS: { file: string; contains: string; why: string }[] = [
  { file: "src/app/ask/ask-page.tsx", contains: "setSort(", why: "a table column header that sorts the table" },
  { file: "src/app/ask/ask-page.tsx", contains: "openMonth(", why: "a date in the results that jumps to that month (like a link)" },
  { file: "src/app/users/users-page.tsx", contains: "uppercase tracking-wider", why: "a table column header that sorts the list" },
  { file: "src/app/users/users-page.tsx", contains: "w-full flex items-center justify-between px-4 py-3 text-left", why: "a user's row: it opens and closes the user's details" },
  { file: "src/app/requests/requests-page.tsx", contains: "inline-flex items-center gap-1 hover:text-slate-300", why: "a table column header that sorts the list" },
  { file: "src/app/settings/settings-page.tsx", contains: "w-full flex items-start justify-between gap-3 p-6 text-left group", why: "a Settings section header: it opens and closes the section" },
  { file: "src/app/schedule-grid.tsx", contains: "jumpToDate(", why: "a day heading that moves the schedule to that day (like a link)" },
  { file: "src/app/schedule-grid.tsx", contains: "setCollapsedAlertSections(", why: "an Alerts section header: it opens and closes the section" },
  { file: "src/app/merge-file-dialog.tsx", contains: "setChanging(", why: "card #1018: the approved mockup draws the Export file box's Change as a link" },
  { file: "src/app/merge-more-menu.tsx", contains: "data-merge-more", why: "card #1018: the approved mockup draws the Merge dialog's More ▾ as a link" },
  { file: "src/app/merge-pairings-dialog.tsx", contains: '<button type="button" className="rounded text-[12px] text-[#fca5a5]', why: "card #1018 L3a: the approved mockup M1c draws a pairing's Remove as red text" },
  { file: "src/app/merge-pairings-dialog.tsx", contains: "data-pairing-undo", why: "card #1020: the approved mockup M1c rev 2 draws a removed pairing's Undo as blue text" },
  { file: "src/app/merge-pairings-dialog.tsx", contains: "data-pairing-col-remove", why: "card #1018 L3b: a remembered column's Remove is the same red text as a pairing's (mockup M1c rows)" },
  { file: "src/app/merge-pairings-dialog.tsx", contains: "data-pairing-col-undo", why: "card #1018 L3b: a removed column's Undo is the same blue text as a pairing's (mockup M1c rev 2)" },
];

function appSources() {
  const files = execSync("git ls-files 'src/**/*.tsx'", { cwd: ROOT }).toString().trim().split("\n")
    .filter((f) => f && !f.includes("__tests__") && f !== "src/components/ui/button.tsx");
  return files.map((f) => ({ name: f, text: readFileSync(path.join(ROOT, f), "utf8") }));
}

const show = (fs: Finding[]) => fs.map((f) => `${f.file}:${f.line} ${JSON.stringify(f.text)}`).join("\n");

describe("card #719: actions look like buttons, labeled, with space", () => {
  const scan = scanSources(appSources());
  const excepted = (p: Scan["plain"][number]) => EXCEPTIONS.some((x) => x.file === p.file && p.opening.includes(x.contains));

  it("T6: the scanner finds known problems and walks the whole app", () => {
    const bad = scanSources([{
      name: "fixture.tsx",
      text: `const BTN = "px-3 py-1 rounded bg-blue-600";
        export function F() { return (<div>
          <div className="flex"><button className="text-xs text-red-400">Remove</button><button className={BTN}>Save</button></div>
          <div className="flex gap-2"><button className={buttonClass("secondary")}>Edit</button>{ok && <Button>Go</Button>}</div>
          <p className="gap-2"><button className={["px-2 rounded", on ? "x" : ""].join(" ")} style={{ background: c }}>Day</button><Button>B</Button></p>
          <Button variant="danger" title="">×</Button>
          <button className="rounded border" aria-label="" title="Up">{up ? "▲" : "▼"}</button>
          <div className="flex rounded border border-slate-700 p-3"><button className="text-red-400">Delete</button></div>
          <div className="flex rounded overflow-hidden border border-slate-700"><button className="px-2">Day</button></div>
          <button className="rounded border border-slate-600" >×</button>
          <button className="rounded border" aria-label="Close" title="Close">×</button>
          <button className="hover:bg-slate-700 rounded">{name}</button>
          <a href="/x" download="x.csv" className="underline">x.csv</a>
        </div>); }`,
    }]);
    expect(bad.buttons).toBe(10);
    expect(bad.plain.map((p) => p.text)).toEqual(["Remove", "Delete", ""]);
    expect(bad.unlabeledIcons.map((p) => p.line)).toEqual([6, 7, 10]);
    expect(bad.textDownloads.map((p) => p.text)).toEqual(["x.csv"]);
    expect(bad.noGap.map((p) => p.line)).toEqual([2, 3, 5]);
    expect(scan.files).toBeGreaterThan(40);
    expect(scan.buttons).toBeGreaterThan(300);
  });

  it("T1: every button looks like a button (or is a listed exception)", () => {
    expect(show(scan.plain.filter((p) => !excepted(p)))).toBe("");
  });

  it("T2: every exception still matches exactly one plain button", () => {
    const stale = EXCEPTIONS.filter((x) => scan.plain.filter((p) => p.file === x.file && p.opening.includes(x.contains)).length !== 1);
    expect(stale).toEqual([]);
  });

  it("T3: a button that shows only a symbol says what it does (aria-label and title)", () => {
    expect(show(scan.unlabeledIcons)).toBe("");
  });

  it("T4: a download link looks like a button", () => {
    expect(show(scan.textDownloads)).toBe("");
  });

  it("T5: buttons side by side have space between them", () => {
    expect(show(scan.noGap)).toBe("");
  });
});
