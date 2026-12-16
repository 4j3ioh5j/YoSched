import { describe, it, expect } from "vitest";
import { filePeople, headerNamesStaff, defaultMatchSettings, normalizeHeader } from "@/lib/merge-file-match";
import type { RawSheet } from "@/lib/merge-file-read";

// Card #1018 L1: the Import file box says how many people the file has ("· 33 people"), read when the
// file is picked. A person counts when a dated sheet's header row names them exactly as the review
// matches a header to a person (initials or name per Settings, or a remembered other name).

const settings = defaultMatchSettings("MM-DD");
const staff = [
  { id: "s1", initials: "AB", name: "Ann Bell", aliases: [] as string[] },
  { id: "s2", initials: "CD", name: "Carl Dunn", aliases: ["C.Dunn"] },
  { id: "s3", initials: "EF", name: "Eve Fox", aliases: [] as string[] },
];
const sheet = (name: string, header: string[], rows: string[][] = []): RawSheet => ({ name, rows: [header, ...rows] });

describe("filePeople", () => {
  it("counts each person named in a dated sheet's header, once across sheets", () => {
    const sheets = [sheet("Jan 2027", ["Date", "AB", "CD"]), sheet("Feb 2027", ["Date", "AB", "EF"])];
    expect(filePeople(sheets, settings, staff)).toBe(3);
  });
  it("matches case and spacing as the review does (normalizeHeader)", () => {
    expect(filePeople([sheet("Jan", ["Date", " ab ", "cd"])], settings, staff)).toBe(2);
  });
  it("counts a remembered other name", () => {
    expect(filePeople([sheet("Jan", ["Date", "c.dunn"])], settings, staff)).toBe(1);
  });
  it("matches full names when Settings match staff by name, and then not initials", () => {
    const byName = { ...settings, staffMatchKey: "name" as const };
    expect(filePeople([sheet("Jan", ["Date", "Ann Bell", "CD"])], byName, staff)).toBe(1);
  });
  it("ignores a sheet with no date header, unknown headers and the date column itself", () => {
    const sheets = [sheet("Notes", ["AB", "CD", "EF"]), sheet("Jan", ["Date", "ZZ", "Total", ""])];
    expect(filePeople(sheets, settings, staff)).toBe(0);
  });
  it("is 0 for no sheets and for no staff", () => {
    expect(filePeople([], settings, staff)).toBe(0);
    expect(filePeople([sheet("Jan", ["Date", "AB"])], settings, [])).toBe(0);
  });
});

describe("headerNamesStaff (shared with the review's column matcher)", () => {
  it("initials, name and alias forms", () => {
    const n = (s: string) => normalizeHeader(s);
    expect(headerNamesStaff(staff[0], n("ab"), "initials")).toBe(true);
    expect(headerNamesStaff(staff[0], n("Ann Bell"), "initials")).toBe(false);
    expect(headerNamesStaff(staff[0], n("ANN BELL"), "name")).toBe(true);
    expect(headerNamesStaff(staff[1], n("C.DUNN"), "name")).toBe(true);
    expect(headerNamesStaff(staff[1], n("C.DUNN"), "initials")).toBe(true);
  });
});
