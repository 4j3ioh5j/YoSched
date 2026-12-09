import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

// Card #613 slice 4: the install guide stays true to the code. Every setting the app and its server tools read is
// in the guide (or listed here as not an install setting), every command it names exists, and it names no real host.
const ROOT = path.resolve(__dirname, "../../..");
const GUIDE = readFileSync(path.join(ROOT, "docs/SERVER-INSTALL.md"), "utf8");

// Read by the code, but not set by whoever installs a server.
// The build stamps the version, commit and maker (next.config.ts); YOSCHED_LOOKUP_URL is internal to prisma/schedule-url.ts.
const NOT_INSTALL = new Set(["NODE_ENV", "NEXT_RUNTIME", "NEXT_PHASE", "VITEST", "YOSCHED_VERSION", "YOSCHED_COMMIT",
  "YOSCHED_COMMITTED_AT", "YOSCHED_BUILT_AT", "YOSCHED_MAKER_NAME", "YOSCHED_MAKER_EMAIL", "YOSCHED_MAKER_URL", "YOSCHED_LOOKUP_URL"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "generated" ? [] : files(p);
    return /\.(ts|tsx|mjs)$/.test(n) ? [p] : [];
  });
}

describe("card #613 s4: the install guide matches the code", () => {
  it("names every setting the app and the server tools read", () => {
    const sources = [...files(path.join(ROOT, "src")), ...files(path.join(ROOT, "scripts")),
      ...["next.config.ts", "prisma.config.ts", "prisma.dir.config.ts", "prisma/schedule-url.ts", "prisma/seed.ts", "prisma/deploy-schedules.ts"].map((f) => path.join(ROOT, f))];
    const keys = new Set(sources.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1])));
    expect(keys.has("AUTH_URL")).toBe(true); // the scan works
    const missing = [...keys].filter((k) => !NOT_INSTALL.has(k) && !GUIDE.includes(`\`${k}\``));
    expect(missing).toEqual([]);
  });

  it("every command it names exists", () => {
    const scripts = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts as Record<string, string>;
    const named = [...GUIDE.matchAll(/pnpm run ([a-z:-]+)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const n of named) expect(Object.keys(scripts)).toContain(n);
    for (const f of [...GUIDE.matchAll(/(scripts\/[a-z-]+\.sh|ops\/[a-z.-]+)/g)].map((m) => m[1])) {
      expect(statSync(path.join(ROOT, f)).isFile()).toBe(true);
    }
  });

  it("names no real host: only example.com and the local machine", () => {
    const hosts = [...GUIDE.matchAll(/https?:\/\/([^/\s"`'<>);]+)/g)].map((m) => m[1]);
    for (const h of hosts) expect(h).toMatch(/(^|\.)example\.com$|^127\.0\.0\.1(:\d+)?$/);
  });

  it("the User Manual's fresh install points to the guide", () => {
    expect(readFileSync(path.join(ROOT, "docs/USER-MANUAL.md"), "utf8")).toMatch(/A fresh install\*\*[\s\S]{0,600}SERVER-INSTALL\.md/);
  });
});
