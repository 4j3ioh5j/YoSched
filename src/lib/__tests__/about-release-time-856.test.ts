import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aboutInfo, releasedText } from "@/lib/about";
import { readBuildInfo } from "@/lib/build-info";

// Card #856: Settings › About YoSched shows WHEN this version went live: the moment the server
// built it (the update script builds right before the restart), shown in the schedule's time zone
// with the date-format setting, on the 24-hour clock with the zone's label. Without a build time
// it falls back to the release commit's time; without either it is unknown, never invented.

const base = { version: "0.1.0", commit: "43dc982", committedAt: "2026-11-15T00:41:07+00:00" };

describe("aboutInfo releasedAt", () => {
  it("is the build time when the build recorded one", () => {
    expect(aboutInfo({ ...base, builtAt: "2026-12-09T21:40:12.345Z" }).releasedAt).toBe("2026-12-09T21:40:12.345Z");
  });

  it("falls back to the release commit's time without a usable build time", () => {
    expect(aboutInfo(base).releasedAt).toBe("2026-11-15T00:41:07.000Z");
    expect(aboutInfo({ ...base, builtAt: "" }).releasedAt).toBe("2026-11-15T00:41:07.000Z");
    expect(aboutInfo({ ...base, builtAt: "yesterday" }).releasedAt).toBe("2026-11-15T00:41:07.000Z");
    expect(aboutInfo({ ...base, builtAt: "2026-02-30T10:00:00Z" }).releasedAt).toBe("2026-11-15T00:41:07.000Z");
  });

  it("is unknown when neither time is usable", () => {
    expect(aboutInfo({ builtAt: "nope", committedAt: "2026-13-45T00:00:00Z" }).releasedAt).toBeNull();
    expect(aboutInfo({}).releasedAt).toBeNull();
  });

  it("leaves the copyright year on the release commit", () => {
    const a = aboutInfo({ ...base, builtAt: "2027-01-02T08:00:00Z" });
    expect(a.copyrightYear).toBe(2026);
  });
});

describe("releasedText", () => {
  it("shows the date and 24-hour time in the schedule's zone, with its label", () => {
    expect(releasedText("2026-12-09T21:40:12.345Z", "America/Los_Angeles", "MMM D, YYYY")).toBe("Dec 9, 2026 13:40 PST");
    expect(releasedText("2026-07-01T16:05:00Z", "America/New_York", "MM/DD/YYYY")).toBe("07/01/2026 12:05 EDT");
    expect(releasedText("2026-12-09T21:40:12.345Z", "UTC", "MMM D, YYYY")).toBe("Dec 9, 2026 21:40 UTC");
  });

  it("uses the zone's calendar date, not UTC's", () => {
    // 03:30 UTC on Dec 10 is still the evening of Dec 9 in Los Angeles.
    expect(releasedText("2026-12-10T03:30:00Z", "America/Los_Angeles", "MMM D, YYYY")).toBe("Dec 9, 2026 19:30 PST");
  });

  it("is null for an unknown time", () => {
    expect(releasedText(null, "UTC", "MMM D, YYYY")).toBeNull();
  });
});

describe("readBuildInfo YOSCHED_BUILT_AT", () => {
  const pkg = { version: "0.1.0" };
  const git = (args: string) => (args.includes("%cI") ? "2026-11-15T00:41:07+00:00\n" : "43dc982\n");
  it("stamps the build's own time", () => {
    const out = readBuildInfo(() => pkg, git, () => new Date("2026-12-09T21:40:12.345Z"));
    expect(out.YOSCHED_BUILT_AT).toBe("2026-12-09T21:40:12.345Z");
  });
  it("stamps the real clock by default", () => {
    const before = Date.now();
    const at = Date.parse(readBuildInfo(() => pkg, git).YOSCHED_BUILT_AT);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});

describe("Settings › About YoSched", () => {
  const src = readFileSync(join(__dirname, "..", "..", "app", "settings", "settings-page.tsx"), "utf8");
  const about = src.slice(src.indexOf("function AboutSection"), src.indexOf("// ─── end About"));
  it("shows the release time in the Settings time zone", () => {
    expect(about).toMatch(/useTimeZone\(\)/);
    expect(about).toMatch(/releasedText\(about\.releasedAt, tz\.zone, dateFormat\)/);
    expect(about).toMatch(/<dt className="text-slate-400">Released<\/dt>/);
  });
  it("the server page passes the build time", () => {
    const page = readFileSync(join(__dirname, "..", "..", "app", "settings", "page.tsx"), "utf8");
    expect(page).toMatch(/builtAt: process\.env\.YOSCHED_BUILT_AT/);
  });
});
