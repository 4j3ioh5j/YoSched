import { describe, it, expect, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  readShowRequests, readRequestFilter, readShowPPRows,
  SHOW_REQUESTS_FIRST, REQUEST_FILTER_FIRST, SHOW_PP_ROWS_FIRST,
} from "../grid-stored-toggles";
import { setStorageScope } from "@/lib/sched-storage";

// Card #997: React #418 (hydration mismatch) on every schedule page load. The grid's
// remembered toggles read localStorage in their useState initializer: the server got the
// default, the browser got the saved value (and for PP rows, a different default), so the
// first browser render differed from the server's HTML. Now every toggle starts at one
// FIRST value on both sides and the saved choice is restored in a layout effect.

const SRC = join(__dirname, "../..");
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");

function store(entries: Record<string, string>) {
  const m = new Map(Object.entries(entries));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
}
const throwing = { getItem: (): string | null => { throw new Error("SecurityError"); } };

afterEach(() => setStorageScope(null));

describe("stored toggle readers (card #997)", () => {
  it("nothing saved: each reader returns its FIRST value, so a fresh browser does not change after the restore", () => {
    for (const s of [null, undefined, store({})]) {
      expect(readShowRequests(s)).toBe(SHOW_REQUESTS_FIRST);
      expect(readRequestFilter(s)).toBe(REQUEST_FILTER_FIRST);
      expect(readShowPPRows(s)).toBe(SHOW_PP_ROWS_FIRST);
    }
  });

  it("the FIRST values are the long-standing browser defaults: RQ shown, filter all, PP rows hidden", () => {
    expect(SHOW_REQUESTS_FIRST).toBe(true);
    expect(REQUEST_FILTER_FIRST).toBe("all");
    expect(SHOW_PP_ROWS_FIRST).toBe(false);
  });

  it("saved choices are read back", () => {
    const s = store({ "yosched:showRequests": "false", "yosched:requestFilter": "denied", "yosched:showPPRows": "true" });
    expect(readShowRequests(s)).toBe(false);
    expect(readRequestFilter(s)).toBe("denied");
    expect(readShowPPRows(s)).toBe(true);
    expect(readRequestFilter(store({ "yosched:requestFilter": "pending" }))).toBe("pending");
    expect(readRequestFilter(store({ "yosched:requestFilter": "approved" }))).toBe("approved");
  });

  it("malformed saved values fall back to the defaults", () => {
    const s = store({ "yosched:showRequests": "yes", "yosched:requestFilter": "declined", "yosched:showPPRows": "" });
    expect(readShowRequests(s)).toBe(false); // anything but "true" is a saved "off", as before
    expect(readRequestFilter(s)).toBe("all");
    expect(readShowPPRows(s)).toBe(false);
  });

  it("storage that throws (private mode) leaves the FIRST values", () => {
    expect(readShowRequests(throwing)).toBe(SHOW_REQUESTS_FIRST);
    expect(readRequestFilter(throwing)).toBe(REQUEST_FILTER_FIRST);
    expect(readShowPPRows(throwing)).toBe(SHOW_PP_ROWS_FIRST);
  });

  it("reads the schedule-scoped key (card #612 S3a), not another schedule's", () => {
    setStorageScope({ id: "s2", first: false });
    const s = store({ "yosched:showPPRows": "true", "yosched:s2:showRequests": "false" });
    expect(readShowPPRows(s)).toBe(false); // the shared old key belongs to the first schedule only
    expect(readShowRequests(s)).toBe(false);
  });
});

describe("the grid starts the toggles at their FIRST values and restores before paint (card #997)", () => {
  it("useState starts at the FIRST constants", () => {
    expect(grid).toContain("useState<boolean>(SHOW_REQUESTS_FIRST)");
    expect(grid).toContain("useState<RequestFilter>(REQUEST_FILTER_FIRST)");
    expect(grid).toContain("useState<boolean>(SHOW_PP_ROWS_FIRST)");
  });

  it("one layout effect restores all three from storage", () => {
    const m = grid.match(/useLayoutEffect\(\(\) => \{\n[^]*?\n  \}, \[\]\);/g) ?? [];
    const restore = m.find((b) => b.includes("readShowPPRows"));
    expect(restore).toBeDefined();
    expect(restore).toContain("try { ls = localStorage; } catch");
    expect(restore).toContain("setShowRequests(readShowRequests(ls))");
    expect(restore).toContain("setRequestFilter(readRequestFilter(ls))");
    expect(restore).toContain("setShowPPRows(readShowPPRows(ls))");
  });
});

// Every useState initializer in a component file: storage and window are browser-only, so an
// initializer that reads them renders differently on the server (React #418).
function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules" || n === "__tests__") return [];
    return statSync(p).isDirectory() ? tsxFiles(p) : n.endsWith(".tsx") ? [p] : [];
  });
}

function lazyInitializers(text: string): string[] {
  const out: string[] = [];
  const re = /useState(?:<[^>()]*(?:<[^>]*>)?[^>()]*>)?\(\s*\(\)\s*=>/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1, i = m.index + m[0].indexOf("(") + 1; // inside useState(
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}

describe("no useState initializer reads browser-only state (card #997)", () => {
  it("the scan finds initializers (it is not vacuous)", () => {
    const found = lazyInitializers(grid);
    expect(found.length).toBeGreaterThan(0);
    expect(lazyInitializers("const [a] = useState(() => { if (typeof window === 'undefined') return 1; return localStorage.length; });")[0])
      .toContain("localStorage");
    expect(lazyInitializers("const [a] = useState<Map<string, number>>(() => new Map());")).toEqual(["() => new Map()"]);
  });

  it("no component file reads localStorage, sessionStorage or window in a useState initializer", () => {
    const bad: string[] = [];
    for (const f of tsxFiles(SRC)) {
      for (const init of lazyInitializers(readFileSync(f, "utf8"))) {
        if (/\blocalStorage\b|\bsessionStorage\b|typeof window|\bwindow\.|\bdocument\./.test(init)) bad.push(`${relative(SRC, f)}: ${init.slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
