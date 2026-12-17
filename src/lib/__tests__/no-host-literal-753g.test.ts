import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import nextConfig from "../../../next.config";
import { BASE_PATH } from "../base-path";

// Card #753 slice G (PLAN T3): no host is written into the code. The server's public address is the install value
// (AUTH_URL), company and schedule addresses are paths under it, and the only URL literal left is the sentinel origin
// address.ts uses to parse relative paths (.invalid can never be a real host).

const ROOT = path.resolve(__dirname, "../../..");
// Card #1030 S3: the Office Open XML namespace and relationship-type names xlsx-stamp.ts writes are fixed
// identifiers from the file format (ECMA-376), never fetched and never a server of ours.
const ALLOWED = new Set(["http://x.invalid", "http://schemas.openxmlformats.org"]);

/** Every tracked source file under src that is not a test. */
function sources(): string[] {
  const out = execFileSync("git", ["ls-files", "src"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\n").filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !/__tests__\/|\.test\.(ts|tsx)$/.test(f));
}

/** The code part of a line: comment lines dropped, a trailing // comment cut (the // of "https://" is kept). */
function code(line: string): string {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("{/*")) return "";
  return line.replace(/(^|\s)\/\/.*$/, "");
}

describe("no host literal in the code, slice G", () => {
  it("finds no http(s) address or mailto address in any non-test source file", () => {
    const found: string[] = [];
    for (const f of sources()) {
      readFileSync(path.join(ROOT, f), "utf8").split("\n").forEach((line, i) => {
        const c = code(line);
        for (const m of c.matchAll(/https?:\/\/[A-Za-z0-9.-]+(:\d+)?/g)) if (!ALLOWED.has(m[0])) found.push(`${f}:${i + 1}: ${m[0]}`);
        for (const m of c.matchAll(/mailto:[^"'`\s]+@[^"'`\s]+/g)) found.push(`${f}:${i + 1}: ${m[0]}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("base-path.ts keeps only the app's own path: no origin, no site address", async () => {
    const mod = await import("../base-path");
    expect(Object.keys(mod)).not.toContain("CANONICAL_ORIGIN");
    expect(Object.keys(mod)).not.toContain("SITE_URL");
  });

  it("next.config.ts serves the app under the same path as BASE_PATH", () => {
    expect(nextConfig.basePath).toBe(BASE_PATH);
  });
});
