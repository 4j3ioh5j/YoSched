import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #1026: the FC List stays open until closed. A written ✓ reloads the page, so the List is
// remembered per tab (sessionStorage, per schedule); a month change keeps it open; it closes with
// the bar (Done, FC off, Live). The rules are unit tested in src/lib/__tests__/approval-bar-1026.test.ts.
const grid = readFileSync(join(__dirname, "..", "schedule-grid.tsx"), "utf8");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

describe("the List survives a reload and a month change", () => {
  it("every open/close goes through setFileListShown, which remembers it per tab", () => {
    const setter = body(grid, "const setFileListShown = useCallback(", "}, []);");
    expect(setter).toContain("setFileListOpen(on);");
    expect(setter).toContain('if (on) schedSet(sessionStorage, "yosched:fileListOpen", "true"); else schedRemove(sessionStorage, "yosched:fileListOpen");');
    expect(setter).toMatch(/try \{[^}]*schedSet\(sessionStorage, "yosched:fileListOpen"/);
    // No other bare setter call: the state's declaration and the one inside setFileListShown only.
    expect(grid.match(/setFileListOpen\(/g)).toHaveLength(1);
    expect(grid).toContain("onClick={() => setFileListShown(!fileListOpen)}>List</button>");
    expect(grid).toContain("onClose={() => setFileListShown(false)}");
  });
  it("restores in the FC layout effect, only via listOpenOnLoad, and drops a flag it does not use", () => {
    const restore = body(grid, 'const fileChangesOn = schedGet(localStorage, "yosched:showFileChanges") === "true";', "}, [");
    expect(restore).toContain("listOpenOnLoad({");
    expect(restore).toContain('listFlag: schedGet(sessionStorage, "yosched:fileListOpen")');
    expect(restore).toContain('schedRemove(sessionStorage, "yosched:fileListOpen")');
  });
  it("closes only when the bar leaves file mode, never on a month change", () => {
    expect(grid).not.toContain("useEffect(() => { setFileListOpen(false); }, [barMode, viewKey]);");
    const close = body(grid, "const fileListBarRef = useRef<BarMode>(barMode);", "}, [barMode, setFileListShown]);");
    expect(close).toContain("if (listClosesOn(fileListBarRef.current, barMode)) setFileListShown(false);");
    expect(close).toContain("fileListBarRef.current = barMode;");
    expect(close).not.toContain("viewKey");
  });
});
