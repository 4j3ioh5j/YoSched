import { describe, it, expect } from "vitest";
import { AUTO_NAME_FALLBACK, DEFAULT_FILE_NAME_PATTERN, FILE_NAME_MAX, autoFileName, identityLine, parseIdentity, recognizeFile, resolveIdentity, withoutCopyMark, type RecognizeInput } from "../merge-file-name";

// Card #993 P2: a file merged with the schedule names itself after its file name, and a file
// YoSched has seen before (its own merged download, the same bytes, or the same name) is
// recognized, so "Show on the schedule" never waits for a name.

const P = DEFAULT_FILE_NAME_PATTERN;

describe("autoFileName", () => {
  it("is the file name without its extension", () => {
    expect(autoFileName("Shared MD schedule.xlsx", P)).toBe("Shared MD schedule");
    expect(autoFileName("roster.csv", P)).toBe("roster");
  });
  it("drops a browser copy mark at the end", () => {
    expect(autoFileName("Shared MD schedule (1).xlsx", P)).toBe("Shared MD schedule");
    expect(autoFileName("Shared MD schedule (12).xlsx", P)).toBe("Shared MD schedule");
  });
  it("keeps a number in brackets that is part of the name", () => {
    expect(autoFileName("Team (2027).xlsx", P)).toBe("Team (2027)");
    expect(autoFileName("Team (A).xlsx", P)).toBe("Team (A)");
  });
  it("gives YoSched's own merged download the name of the file it was made from", () => {
    expect(autoFileName("Shared MD schedule merged 2026-12-16.xlsx", P)).toBe("Shared MD schedule");
    expect(autoFileName("Shared MD schedule merged 2026-12-16 (2).xlsx", P)).toBe("Shared MD schedule");
  });
  it("reverses a custom pattern, and leaves a name that does not fit it alone", () => {
    expect(autoFileName("2026-12-16 - Shared MD.xlsx", "{date} - {original}")).toBe("Shared MD");
    expect(autoFileName("Shared MD merged 2026-12-16.xlsx", "{date} - {original}")).toBe("Shared MD merged 2026-12-16");
    expect(autoFileName("Shared MD merged 2026-13-99.xlsx", P)).toBe("Shared MD merged 2026-13-99");
  });
  it("a pattern without {date} or without {original} never strips anything", () => {
    expect(autoFileName("Shared MD copy.xlsx", "{original} copy")).toBe("Shared MD copy");
    expect(autoFileName("merged 2026-12-16.xlsx", "merged {date}")).toBe("merged 2026-12-16");
  });
  it("collapses spaces and drops control characters", () => {
    expect(autoFileName("  Shared \t MD\u0007  schedule .xlsx", P)).toBe("Shared MD schedule");
  });
  it("is at most FILE_NAME_MAX characters", () => {
    const n = autoFileName(`${"x".repeat(200)}.xlsx`, P);
    expect(n).toHaveLength(FILE_NAME_MAX);
  });
  it("never empty", () => {
    expect(autoFileName(".xlsx", P)).toBe(AUTO_NAME_FALLBACK);
    expect(autoFileName("", P)).toBe(AUTO_NAME_FALLBACK);
    expect(autoFileName(" (1).xlsx", P)).toBe(AUTO_NAME_FALLBACK);
  });
  it("a file with no extension keeps its whole name", () => {
    expect(autoFileName("Shared MD", P)).toBe("Shared MD");
  });
});

describe("withoutCopyMark", () => {
  it("removes ' (n)' before the extension only", () => {
    expect(withoutCopyMark("a merged 2026-12-16 (1).xlsx")).toBe("a merged 2026-12-16.xlsx");
    expect(withoutCopyMark("a (1) b.xlsx")).toBe("a (1) b.xlsx");
    expect(withoutCopyMark("a.xlsx")).toBe("a.xlsx");
  });
});

const base = (over: Partial<RecognizeInput> = {}): RecognizeInput => ({
  uploadName: "Shared MD merged 2026-12-16.xlsx",
  autoName: "Shared MD",
  exports: [],
  hashed: [],
  files: [],
  ...over,
});
const at = (s: string) => new Date(s);

describe("recognizeFile", () => {
  it("nothing known: a new file under the auto name", () => {
    expect(recognizeFile(base())).toEqual({ kind: "new", name: "Shared MD" });
  });
  it("card #1030 S3: the stamp's kept export comes before everything, whatever the upload is called", () => {
    const r = recognizeFile(base({
      uploadName: "Shared MD.xlsx",
      stamped: { fileId: "f9", fileName: "Dept roster.xlsx", exportedAt: at("2026-12-15T09:00:00Z"), fileLabel: "Dept roster", range: { start: "2027-01-01", end: "2027-01-31" } },
      exports: [{ fileId: "f1", fileName: "Shared MD.xlsx", exportedAt: at("2026-12-16T10:00:00Z"), fileLabel: "Shared MD" }],
      hashed: [{ fileId: "f2", fileLabel: "Corey", at: at("2026-12-16T11:00:00Z") }],
      files: [{ id: "f4", name: "Shared MD" }],
    }));
    expect(r).toEqual({ kind: "export", fileId: "f9", name: "Dept roster", exportedAt: "2026-12-15T09:00:00.000Z", exportFileName: "Dept roster.xlsx", range: { start: "2027-01-01", end: "2027-01-31" } });
    expect(recognizeFile(base({ stamped: null, files: [{ id: "f4", name: "Shared MD" }] }))).toEqual({ kind: "name", fileId: "f4", name: "Shared MD" });
  });
  it("YoSched's merged download comes first, newest wins", () => {
    const r = recognizeFile(base({
      exports: [
        { fileId: "f2", fileName: "Shared MD merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T10:00:00Z"), fileLabel: "Shared MD" },
        { fileId: "f2", fileName: "Shared MD merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T11:00:00Z"), fileLabel: "Shared MD" },
      ],
      hashed: [{ fileId: "f3", fileLabel: "Same", at: at("2026-12-16T12:00:00Z") }],
      files: [{ id: "f4", name: "Shared MD" }],
    }));
    expect(r).toEqual({ kind: "export", fileId: "f2", name: "Shared MD", exportedAt: "2026-12-16T11:00:00.000Z", exportFileName: "Shared MD merged 2026-12-16.xlsx" });
  });
  it("a merged download saved twice by the browser (' (1)') is still that download", () => {
    const r = recognizeFile(base({
      uploadName: "Shared MD merged 2026-12-16 (1).xlsx",
      exports: [{ fileId: "f1", fileName: "Shared MD merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T10:00:00Z"), fileLabel: "Shared MD" }],
    }));
    expect(r.kind).toBe("export");
  });
  it("downloads of two different files with the same name prove nothing: the same bytes decide", () => {
    const r = recognizeFile(base({
      exports: [
        { fileId: "f1", fileName: "Shared MD merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T10:00:00Z"), fileLabel: "A" },
        { fileId: "f2", fileName: "Shared MD merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T11:00:00Z"), fileLabel: "B" },
      ],
      hashed: [{ fileId: "f1", fileLabel: "A", at: at("2026-12-16T12:00:00Z") }],
    }));
    expect(r).toEqual({ kind: "same", fileId: "f1", name: "A" });
  });
  it("an export whose name differs is not a match", () => {
    const r = recognizeFile(base({ exports: [{ fileId: "f1", fileName: "Other merged 2026-12-16.xlsx", exportedAt: at("2026-12-16T10:00:00Z"), fileLabel: "Other" }] }));
    expect(r.kind).toBe("new");
  });
  it("the same bytes merged before come next, newest wins", () => {
    const r = recognizeFile(base({
      hashed: [{ fileId: "f1", fileLabel: "A", at: at("2026-12-01T00:00:00Z") }, { fileId: "f2", fileLabel: "B", at: at("2026-12-02T00:00:00Z") }],
      files: [{ id: "f4", name: "Shared MD" }],
    }));
    expect(r).toEqual({ kind: "same", fileId: "f2", name: "B" });
  });
  it("then a file of the same name", () => {
    expect(recognizeFile(base({ files: [{ id: "f4", name: "Shared MD" }, { id: "f5", name: "Other" }] }))).toEqual({ kind: "name", fileId: "f4", name: "Shared MD" });
  });
  it("an exact name beats a name differing only in case", () => {
    expect(recognizeFile(base({ files: [{ id: "f4", name: "shared md" }, { id: "f5", name: "Shared MD" }] }))).toEqual({ kind: "name", fileId: "f5", name: "Shared MD" });
  });
  it("one name differing only in case matches it", () => {
    expect(recognizeFile(base({ files: [{ id: "f4", name: "SHARED MD" }] }))).toEqual({ kind: "name", fileId: "f4", name: "SHARED MD" });
  });
  it("two names differing only in case: never a guess, a new file", () => {
    expect(recognizeFile(base({ files: [{ id: "f4", name: "SHARED MD" }, { id: "f5", name: "shared md" }] }))).toEqual({ kind: "new", name: "Shared MD" });
  });
});

// The dialog trusts only a well-formed identity from the server; anything else is read in the
// browser instead (an older server, or a reply it cannot use).
describe("parseIdentity", () => {
  it("accepts each kind the server sends", () => {
    const e = { kind: "export", fileId: "f1", name: "A", exportedAt: "2026-12-16T10:00:00.000Z", exportFileName: "A merged 2026-12-16.xlsx" };
    expect(parseIdentity(e)).toEqual(e);
    expect(parseIdentity({ kind: "same", fileId: "f1", name: "A" })).toEqual({ kind: "same", fileId: "f1", name: "A" });
    expect(parseIdentity({ kind: "name", fileId: "f1", name: "A" })).toEqual({ kind: "name", fileId: "f1", name: "A" });
    expect(parseIdentity({ kind: "new", name: "A" })).toEqual({ kind: "new", name: "A" });
  });
  it("drops what it does not know", () => {
    for (const bad of [undefined, null, "x", {}, { kind: "same", name: "A" }, { kind: "same", fileId: "", name: "A" }, { kind: "name", fileId: "f1" },
      { kind: "new", name: "" }, { kind: "export", fileId: "f1", name: "A" }, { kind: "guess", fileId: "f1", name: "A" }]) {
      expect(parseIdentity(bad)).toBeNull();
    }
  });
  it("keeps only the fields of its kind", () => {
    expect(parseIdentity({ kind: "new", name: "A", fileId: "f9" })).toEqual({ kind: "new", name: "A" });
  });
});

describe("identityLine", () => {
  const when = (iso: string) => `at ${iso}`;
  const files = [{ id: "f1", name: "Shared MD" }];
  it("says it is reading until the file is known", () => {
    expect(identityLine({ auto: null, choice: null, files, autoName: "X" }, when)).toEqual({ name: "", note: "Reading the file…" });
  });
  it("names each recognized kind", () => {
    expect(identityLine({ auto: { kind: "export", fileId: "f1", name: "Shared MD", exportedAt: "T", exportFileName: "S.xlsx" }, choice: null, files, autoName: "X" }, when))
      .toEqual({ name: "Shared MD", note: "your export at T (S.xlsx)" });
    expect(identityLine({ auto: { kind: "same", fileId: "f1", name: "Shared MD" }, choice: null, files, autoName: "X" }, when)).toEqual({ name: "Shared MD", note: "imported before (the same file)" });
    expect(identityLine({ auto: { kind: "name", fileId: "f1", name: "Shared MD" }, choice: null, files, autoName: "X" }, when)).toEqual({ name: "Shared MD", note: "imported before" });
    expect(identityLine({ auto: { kind: "new", name: "Roster" }, choice: null, files, autoName: "Roster" }, when)).toEqual({ name: "Roster", note: "new, named after the file" });
  });
  it("a choice under Change wins over what was recognized, even while reading", () => {
    const auto = { kind: "name", fileId: "f1", name: "Shared MD" } as const;
    expect(identityLine({ auto, choice: { fileId: "f2", name: "", by: "user" }, files: [...files, { id: "f2", name: "Other" }], autoName: "X" }, when)).toEqual({ name: "Other", note: "chosen by you" });
    expect(identityLine({ auto: null, choice: { fileId: "", name: "Mine", by: "user" }, files, autoName: "X" }, when)).toEqual({ name: "Mine", note: "new, named by you" });
  });
  it("a new file under Change whose box still holds the file's own name is named after the file (review #7042 nit)", () => {
    expect(identityLine({ auto: { kind: "name", fileId: "f1", name: "Shared MD" }, choice: { fileId: "", name: " Roster ", by: "user" }, files, autoName: "Roster" }, when)).toEqual({ name: "Roster", note: "new, named after the file" });
  });
  it("an emptied name box falls back to the file's own name", () => {
    expect(identityLine({ auto: null, choice: { fileId: "", name: "  ", by: "user" }, files, autoName: "Roster" }, when)).toEqual({ name: "Roster", note: "new, named after the file" });
  });
  it("a file made by Show on the schedule or Apply says so", () => {
    expect(identityLine({ auto: { kind: "new", name: "Roster" }, choice: { fileId: "f7", name: "Roster", by: "made" }, files, autoName: "Roster" }, when)).toEqual({ name: "Roster", note: "added to YoSched" });
  });
});

// The dialog's file identity, from the two replies it waits on (file-months and /start, in either
// order) and a choice under Change. Review #7034 WARNING 1: a file the server recognized is never
// taken for a new one because /start (older, or not in yet) does not list it.
describe("resolveIdentity", () => {
  const known = { kind: "name", fileId: "f9", name: "Shared MD" } as const;
  const start = { files: [{ id: "f1", name: "Other" }] };
  it("no file: nothing to wait for", () => {
    expect(resolveIdentity({ uploadName: null, ident: null, choice: null, start: null })).toMatchObject({ ready: true, fileId: "", newName: "", autoName: "" });
  });
  it("waits for the file-months reply", () => {
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: null, choice: null, start })).toMatchObject({ ready: false, auto: null, fileId: "", newName: "" });
  });
  it("the server's identity, file-months first (/start not in yet)", () => {
    const r = resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: null, start: null });
    expect(r).toMatchObject({ ready: true, fileId: "f9", newName: "" });
    expect(r.fileChoices).toEqual([{ id: "f9", name: "Shared MD" }]);
  });
  it("the server's identity, /start first without that file (made after /start): still that file, added to the list", () => {
    const r = resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: null, start });
    expect(r).toMatchObject({ ready: true, fileId: "f9", newName: "" });
    expect(r.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f9", name: "Shared MD" }]);
  });
  it("a file /start lists is not listed twice", () => {
    const r = resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: null, start: { files: [{ id: "f9", name: "Shared MD" }] } });
    expect(r.fileChoices).toEqual([{ id: "f9", name: "Shared MD" }]);
  });
  it("a new file is made under its auto name", () => {
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: null, start })).toMatchObject({ ready: true, fileId: "", newName: "Roster" });
  });
  it("fallback (no usable identity) waits for /start, then matches its files by name", () => {
    expect(resolveIdentity({ uploadName: "Other.xlsx", ident: { value: "fallback" }, choice: null, start: null })).toMatchObject({ ready: false });
    expect(resolveIdentity({ uploadName: "Other.xlsx", ident: { value: "fallback" }, choice: null, start })).toMatchObject({ ready: true, fileId: "f1", newName: "" });
    expect(resolveIdentity({ uploadName: "Roster (1).xlsx", ident: { value: "fallback" }, choice: null, start })).toMatchObject({ ready: true, fileId: "", newName: "Roster" });
  });
  it("fallback reads the name with the Settings pattern from /start", () => {
    const r = resolveIdentity({ uploadName: "2026-12-16 - Roster.xlsx", ident: { value: "fallback" }, choice: null, start: { ...start, fileNamePattern: "{date} - {original}" } });
    expect(r).toMatchObject({ autoName: "Roster", newName: "Roster" });
  });
  it("a choice under Change wins, before and after the reply", () => {
    const pick = { fileId: "f1", name: "", by: "user" } as const;
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: null, choice: pick, start })).toMatchObject({ ready: true, fileId: "f1", newName: "" });
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: pick, start })).toMatchObject({ ready: true, fileId: "f1", newName: "" });
  });
  // Review #7042 WARNING: Show on the schedule / Apply made a file after /start was read; the
  // file it made stays in the list (and stays chosen) until /start is read again.
  it("a file made by Show or Apply is listed though a stale /start lacks it", () => {
    const made = { fileId: "f7", name: "Roster", by: "made" } as const;
    const r = resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: made, start });
    expect(r).toMatchObject({ ready: true, fileId: "f7", newName: "" });
    expect(r.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f7", name: "Roster" }]);
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: made, start: { files: [{ id: "f7", name: "Roster" }] } }).fileChoices).toEqual([{ id: "f7", name: "Roster" }]);
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: made, start: null }).fileChoices).toEqual([{ id: "f7", name: "Roster" }]);
  });
  it("a recognized file and a made file are both listed, once each", () => {
    const r = resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: { fileId: "f7", name: "Roster", by: "made" }, start });
    expect(r.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f9", name: "Shared MD" }, { id: "f7", name: "Roster" }]);
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: { fileId: "f9", name: "Shared MD", by: "made" }, start }).fileChoices)
      .toEqual([{ id: "f1", name: "Other" }, { id: "f9", name: "Shared MD" }]);
  });
  // Review #7049 WARNING: the dialog's own list of files it made keeps them under Change after
  // another file is chosen, though a stale /start never listed them.
  it("files the dialog made stay listed after another file is chosen", () => {
    const made = [{ id: "f7", name: "Roster" }];
    const r = resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: { fileId: "f1", name: "", by: "user" }, start, made });
    expect(r).toMatchObject({ fileId: "f1", newName: "" });
    expect(r.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f7", name: "Roster" }]);
    // Chosen back: the made file again, listed once.
    const back = resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: { fileId: "f7", name: "", by: "user" }, start, made });
    expect(back).toMatchObject({ fileId: "f7", newName: "" });
    expect(back.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f7", name: "Roster" }]);
    // A new file under Change, and before /start is in at all.
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: { kind: "new", name: "Roster" } }, choice: { fileId: "", name: "", by: "user" }, start, made }).fileChoices)
      .toEqual([{ id: "f1", name: "Other" }, { id: "f7", name: "Roster" }]);
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: null, choice: { fileId: "f1", name: "", by: "user" }, start: null, made }).fileChoices).toEqual([{ id: "f7", name: "Roster" }]);
  });
  // Review #7054 WARNING: on an older server (or a failed identity request) the browser matches the
  // name itself; a file this dialog made is one of the files it matches, though /start lacks it.
  it("fallback matching includes the files the dialog made: the same upload again is that file", () => {
    const made = [{ id: "f7", name: "Roster" }];
    const r = resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: "fallback" }, choice: null, start, made });
    expect(r.auto).toEqual({ kind: "name", fileId: "f7", name: "Roster" });
    expect(r).toMatchObject({ ready: true, fileId: "f7", newName: "" });
    expect(r.fileChoices).toEqual([{ id: "f1", name: "Other" }, { id: "f7", name: "Roster" }]);
    // Case folded, as for /start's files; a /start file of the same id is not matched twice.
    expect(resolveIdentity({ uploadName: "roster.xlsx", ident: { value: "fallback" }, choice: null, start, made })).toMatchObject({ fileId: "f7" });
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: "fallback" }, choice: null, start: { files: made }, made })).toMatchObject({ fileId: "f7" });
    // Still waits for /start (its name pattern decides the auto name).
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: { value: "fallback" }, choice: null, start: null, made })).toMatchObject({ ready: false });
  });
  it("a file picked from the list (no name of its own) never adds a nameless entry", () => {
    expect(resolveIdentity({ uploadName: "Roster.xlsx", ident: null, choice: { fileId: "fx", name: "", by: "user" }, start }).fileChoices).toEqual([{ id: "f1", name: "Other" }]);
  });
  it("a made file /start or the server already lists is not listed twice", () => {
    const made = [{ id: "f1", name: "Other" }, { id: "f9", name: "Shared MD" }];
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: null, start, made }).fileChoices)
      .toEqual([{ id: "f1", name: "Other" }, { id: "f9", name: "Shared MD" }]);
  });
  it("a new file chosen under Change: the box's name, else the file's own", () => {
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: { fileId: "", name: " Mine ", by: "user" }, start })).toMatchObject({ fileId: "", newName: "Mine" });
    expect(resolveIdentity({ uploadName: "Shared MD.xlsx", ident: { value: known }, choice: { fileId: "", name: "", by: "user" }, start })).toMatchObject({ fileId: "", newName: "Shared MD" });
  });
});
