import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DateField, openPicker, canShowPicker, markPickerFallback, PICKER_ATTR } from "@/components/date-field";

// Card #1032: every date entry keeps the browser's own date input (typing, locale order, validation) and gets a
// visible calendar button beside it that opens the browser's picker. The picker is optional: typing keeps working.

const ROOT = join(__dirname, "../../..");
const SRC = join(ROOT, "src");

function target(over: Partial<{ disabled: boolean; readOnly: boolean; showPicker: (() => void) | undefined }> = {}) {
  const t = { disabled: false, readOnly: false, showPicker: vi.fn() as (() => void) | undefined, focus: vi.fn(), ...over };
  return t;
}

describe("card #1032: openPicker", () => {
  it("opens the browser's picker when it can, and does not move focus", () => {
    const t = target();
    expect(openPicker(t)).toBe("picker");
    expect(t.showPicker).toHaveBeenCalledTimes(1);
    expect(t.focus).not.toHaveBeenCalled();
  });
  it("falls back to focus when showPicker throws (no user activation, a cross-origin frame)", () => {
    const t = target({ showPicker: vi.fn(() => { throw new DOMException("not allowed", "NotAllowedError"); }) });
    expect(openPicker(t)).toBe("focus");
    expect(t.focus).toHaveBeenCalledTimes(1);
  });
  it("falls back to focus when the browser has no showPicker", () => {
    const t = target({ showPicker: undefined });
    expect(openPicker(t)).toBe("focus");
    expect(t.focus).toHaveBeenCalledTimes(1);
  });
  it("does nothing for a disabled or read-only input, or none at all", () => {
    for (const t of [target({ disabled: true }), target({ readOnly: true })]) {
      expect(openPicker(t)).toBe("none");
      expect(t.showPicker).not.toHaveBeenCalled();
      expect(t.focus).not.toHaveBeenCalled();
    }
    expect(openPicker(null)).toBe("none");
    expect(openPicker(undefined)).toBe("none");
  });
  it("calls showPicker on the input itself (a detached call throws Illegal invocation in browsers)", () => {
    const sp = vi.fn();
    const t = target({ showPicker: sp });
    openPicker(t);
    expect(sp.mock.contexts[0]).toBe(t);
  });
});

const html = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(DateField, { value: "2027-01-05", onChange: () => {}, ...props } as Parameters<typeof DateField>[0]));
const inputTag = (h: string) => h.match(/<input[^>]*>/)![0];
const buttonTag = (h: string) => h.match(/<button[^>]*>/)![0];

describe("card #1032: DateField markup", () => {
  it("keeps the native date input with every prop it is given", () => {
    const h = html({ id: "shift-balance-from", min: "2027-01-01", max: "2027-12-31", "aria-label": "From", className: "w-full px-3", required: true });
    const i = inputTag(h);
    expect(i).toContain('type="date"');
    expect(i).toContain('value="2027-01-05"');
    expect(i).toContain('min="2027-01-01"');
    expect(i).toContain('max="2027-12-31"');
    expect(i).toContain('id="shift-balance-from"');
    expect(i).toContain('aria-label="From"');
    expect(i).toContain('class="yd-date w-full px-3"');
    expect(i).toContain("required");
  });
  it("draws the input in the dark color scheme, so the browser's icon and picker show on the dark theme", () => {
    expect(inputTag(html({}))).toMatch(/style="color-scheme:dark"/);
    // A given style merges in; it does not replace the color scheme.
    expect(inputTag(html({ style: { width: "9rem" } }))).toMatch(/style="color-scheme:dark;width:9rem"/);
  });
  it("puts an ordinary button after the input, named for the field", () => {
    const h = html({ "aria-label": "To" });
    const b = buttonTag(h);
    expect(h.indexOf("<input")).toBeLessThan(h.indexOf("<button"));
    expect(b).toContain('type="button"');
    expect(b).toContain('aria-label="Open calendar for To"');
    expect(b).toContain('title="Pick a date"');
    expect(b).not.toContain('disabled=""');
    expect(buttonTag(html({}))).toContain('aria-label="Open calendar"');
    // A field named by its visible label names the button without taking over the input's name.
    const named = html({ calendarLabel: "Start date" });
    expect(buttonTag(named)).toContain('aria-label="Open calendar for Start date"');
    expect(inputTag(named)).not.toContain("aria-label");
    expect(inputTag(named)).not.toContain("calendarLabel");
  });
  it("the button is disabled when the input is disabled or read-only", () => {
    expect(buttonTag(html({ disabled: true }))).toContain('disabled=""');
    expect(inputTag(html({ disabled: true }))).toContain('disabled=""');
    expect(buttonTag(html({ readOnly: true }))).toContain('disabled=""');
    expect(inputTag(html({ readOnly: true }))).toContain('readOnly=""');
  });
  it("the wrapper takes its own class; the input's class stays on the input", () => {
    const h = html({ wrapperClassName: "flex w-full", className: "flex-1 min-w-0" });
    expect(h).toMatch(/^<span class="[^"]*\bflex w-full\b/);
    expect(inputTag(h)).toContain('class="yd-date flex-1 min-w-0"');
    expect(inputTag(html({}))).toContain('class="yd-date"');
  });
});

describe("card #1032: one calendar per field", () => {
  it("globals.css hides WebKit's in-field icon on DateField inputs only, and not once the picker has fallen back", () => {
    const css = readFileSync(join(SRC, "app/globals.css"), "utf8");
    expect(css).toMatch(/html:not\(\[data-date-picker="off"\]\) \.yd-date::-webkit-calendar-picker-indicator\s*\{\s*display:\s*none;\s*\}/);
    // No other rule touches the indicator (an unscoped one would hide it everywhere, fallback included).
    expect(css.match(/::-webkit-calendar-picker-indicator/g)?.length).toBe(1);
    expect(PICKER_ATTR).toBe("data-date-picker");
  });
});

// Review #7480 WARNING: where the button can only focus the input (no showPicker, or it throws), the browser's own icon
// must come back, so the person still has a calendar.
describe("card #1032 follow-up: the native icon returns when the picker falls back", () => {
  it("canShowPicker reads the input prototype", () => {
    expect(canShowPicker({ showPicker() {} })).toBe(true);
    expect(canShowPicker({})).toBe(false);
    expect(canShowPicker({ showPicker: "no" })).toBe(false);
    expect(canShowPicker(null)).toBe(false);
    expect(canShowPicker(undefined)).toBe(false);
  });
  it("markPickerFallback marks the page off (idempotent)", () => {
    const attrs = new Map<string, string>();
    const root = { setAttribute: (n: string, v: string) => void attrs.set(n, v) };
    markPickerFallback(root);
    markPickerFallback(root);
    expect([...attrs]).toEqual([["data-date-picker", "off"]]);
    expect(() => markPickerFallback(null)).not.toThrow();
  });
  it("DateField marks the fallback on mount without showPicker, and after a click that could only focus", () => {
    const src = readFileSync(join(SRC, "components/date-field.tsx"), "utf8");
    expect(src).toMatch(/useEffect\(\(\) => \{\s*if \(!canShowPicker\(HTMLInputElement\.prototype\)\) markPickerFallback\(document\.documentElement\);\s*\}, \[\]\);/);
    expect(src).toMatch(/if \(openPicker\(ref\.current\) === "focus"\) markPickerFallback\(document\.documentElement\);/);
  });
});

describe("card #1032: every date entry uses DateField", () => {
  function files(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name === "__tests__" || name === "generated") continue;
        out.push(...files(p));
      } else if (/\.(tsx|ts)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
    }
    return out;
  }
  it("no raw date input is left in src outside date-field.tsx", () => {
    const raw = files(SRC)
      .filter((p) => !p.endsWith(join("components", "date-field.tsx")))
      .filter((p) => /\btype=\{?["']date["']\}?/.test(readFileSync(p, "utf8")))
      .map((p) => relative(ROOT, p));
    expect(raw).toEqual([]);
  });
  it.each([
    ["src/app/my-requests/my-requests-page.tsx", 2],
    ["src/app/ask/ask-page.tsx", 2],
    ["src/app/merge-file-dialog.tsx", 2],
    ["src/app/equity/controls/DateRangePicker.tsx", 2],
    ["src/app/settings/settings-page.tsx", 3],
  ])("%s has its %i date fields as DateField", (file, n) => {
    const s = readFileSync(join(ROOT, file), "utf8");
    expect(s).toMatch(/import \{ DateField \} from "@\/components\/date-field";/);
    expect(s.match(/<DateField\b/g)?.length ?? 0).toBe(n);
  });
  it("the sites keep what they had: End's min, Ask's labels, Settings' disabled and id", () => {
    const mine = readFileSync(join(ROOT, "src/app/my-requests/my-requests-page.tsx"), "utf8");
    expect(mine).toMatch(/<DateField[^>]*\bmin=\{startDate \|\| undefined\}/);
    const ask = readFileSync(join(ROOT, "src/app/ask/ask-page.tsx"), "utf8");
    expect(ask).toMatch(/<DateField aria-label="From"/);
    expect(ask).toMatch(/<DateField aria-label="To"/);
    const settings = readFileSync(join(ROOT, "src/app/settings/settings-page.tsx"), "utf8");
    expect(settings.match(/<DateField[^>]*?\bdisabled=\{!canEdit\}/g)?.length).toBe(2);
    expect(settings).toMatch(/<DateField[^>]*\bid="shift-balance-from"/);
    // Every field has a distinct button name: aria-label or calendarLabel on each one.
    for (const f of ["my-requests/my-requests-page.tsx", "ask/ask-page.tsx", "merge-file-dialog.tsx", "equity/controls/DateRangePicker.tsx", "settings/settings-page.tsx"]) {
      const s = readFileSync(join(ROOT, "src/app", f), "utf8");
      for (const tag of s.match(/<DateField\b[\s\S]*?\/>/g) ?? []) expect(tag, f).toMatch(/\b(aria-label|calendarLabel)="/);
    }
  });
});
