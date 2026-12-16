import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";
import { FILE_NAME_MAX } from "@/lib/merge-store";

// Card #611 slice 3: Settings › File merge. One settings row saved whole with a compare-and-set
// on the time the page loaded it; saved layouts, file identities and other header names, each
// checked against what YoSched has now. Reading needs settings:view, every change settings:edit.

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  t: {} as Record<string, Row[]>,
  seq: 0,
  clock: 1_000,
  locks: [] as string[],
  perms: ["settings:view", "settings:edit"] as string[],
  raceCreate: false,
}));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p?: string) =>
    p === undefined || db.perms.includes(p)
      ? { error: null, session: { user: { id: "u" } }, userId: "u", permissions: db.perms, staffId: null }
      : { error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) },
}));

vi.mock("@/lib/prisma", () => {
  const tbl = (n: string) => (db.t[n] ??= []);
  const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
  const matches = (r: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date) && "in" in (v as Row)) return ((v as { in: unknown[] }).in).includes(r[k]);
    if (v && typeof v === "object" && !(v instanceof Date) && "notIn" in (v as Row)) return !((v as { notIn: unknown[] }).notIn).includes(r[k]);
    return same(r[k] ?? null, v);
  });
  const p2002 = () => Object.assign(new Error("unique"), { code: "P2002" });
  const stamp = () => new Date(++db.clock);
  const unique: Record<string, string[][]> = {
    merge_settings: [["id"]],
    merge_layouts: [["name"]],
    merge_files: [["name"]],
    merge_staff_aliases: [["staffId", "normalized"]],
    merge_code_aliases: [["normalized"]],
  };
  const clash = (name: string, row: Row, except?: Row) =>
    (unique[name] ?? []).some((keys) => tbl(name).some((r) => r !== except && keys.every((k) => r[k] === row[k])));
  const pick = (r: Row, select?: Record<string, unknown>) => {
    if (!select) return { ...r };
    const o: Row = {};
    for (const k of Object.keys(select)) {
      if (k === "_count") o._count = { baselines: tbl("merge_baselines").filter((b) => b.fileId === r.id).length };
      else o[k] = r[k];
    }
    return o;
  };
  const delegate = (name: string) => ({
    findUnique: async (a: { where: Row; select?: Record<string, unknown> }) => { const r = tbl(name).find((x) => matches(x, a.where)); return r ? pick(r, a.select) : null; },
    findFirst: async (a: { where?: Row } = {}) => { const r = tbl(name).find((x) => matches(x, a.where)); return r ? { ...r } : null; },
    findMany: async (a: { where?: Row; select?: Record<string, unknown> } = {}) => tbl(name).filter((r) => matches(r, a.where)).map((r) => pick(r, a.select)),
    create: async (a: { data: Row }) => {
      const row: Row = { id: `${name}-${++db.seq}`, ...a.data, updatedAt: stamp() };
      if (db.raceCreate && name === "merge_settings") throw p2002();
      if (clash(name, row)) throw p2002();
      tbl(name).push(row);
      return { ...row };
    },
    createMany: async (a: { data: Row[] }) => {
      for (const d of a.data) { const row = { id: `${name}-${++db.seq}`, ...d }; if (clash(name, row)) throw p2002(); tbl(name).push(row); }
      return { count: a.data.length };
    },
    updateMany: async (a: { where: Row; data: Row }) => {
      const hits = tbl(name).filter((r) => matches(r, a.where));
      for (const r of hits) { if (clash(name, { ...r, ...a.data }, r)) throw p2002(); }
      for (const r of hits) Object.assign(r, a.data, { updatedAt: stamp() });
      return { count: hits.length };
    },
    deleteMany: async (a: { where: Row }) => {
      const before = tbl(name).length;
      const gone = tbl(name).filter((r) => matches(r, a.where));
      db.t[name] = tbl(name).filter((r) => !matches(r, a.where));
      if (name === "merge_files") for (const f of gone) db.t.merge_baselines = tbl("merge_baselines").filter((b) => b.fileId !== f.id);
      if (name === "merge_layouts") for (const l of gone) for (const f of tbl("merge_files")) if (f.layoutId === l.id) f.layoutId = null;
      return { count: before - tbl(name).length };
    },
  });
  const client: Record<string, unknown> = {
    mergeSettings: delegate("merge_settings"),
    mergeLayout: delegate("merge_layouts"),
    mergeFile: delegate("merge_files"),
    mergeStaffAlias: delegate("merge_staff_aliases"),
    mergeCodeAlias: delegate("merge_code_aliases"),
    // Card #993 P3c: a list save frees the texts it assigns from Don't import.
    mergeSkipText: delegate("merge_skip_texts"),
    // Card #1022 W2: a name change forgets files' remembered person answers (behavior: real-DB test
    // merge-file-columns-pairing-1022; this in-memory table stays empty).
    mergeFileColumn: delegate("merge_file_columns"),
    staff: delegate("staff"),
    shiftType: delegate("shift_types"),
    printAggregateColumn: delegate("print_aggregate_columns"),
    countColumn: delegate("count_columns"),
    $executeRaw: async (s: TemplateStringsArray, ...v: unknown[]) => { db.locks.push(s.join("?") + v.join(",")); return 1; },
  };
  client.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(client);
  return { prisma: client };
});

import * as settingsRoute from "../file-merge/route";
import * as layoutsRoute from "../file-merge/layouts/route";
import * as layoutRoute from "../file-merge/layouts/[id]/route";
import * as filesRoute from "../file-merge/files/route";
import * as fileRoute from "../file-merge/files/[id]/route";
import * as aliasesRoute from "../file-merge/aliases/route";
import * as codeAliasesRoute from "../file-merge/code-aliases/route";
import * as pairingRoute from "../file-merge/pairing/route";

const req = (body?: unknown) => ({ json: async () => (body === undefined ? Promise.reject(new Error("no body")) : body) }) as unknown as NextRequest;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

beforeEach(() => {
  db.t = {
    staff: [{ id: "s1", initials: "AB", name: "Ann Baker" }, { id: "s2", initials: "CD", name: "Cy Dunn" }],
    shift_types: [{ id: "card", code: "CARD", dedicatedColumn: true }, { id: "d", code: "D", dedicatedColumn: false }],
    print_aggregate_columns: [{ id: "agg1", label: "OTHER" }],
    count_columns: [{ id: "cnt1", label: "#" }],
  };
  db.seq = 0;
  db.clock = 1_000;
  db.locks = [];
  db.perms = ["settings:view", "settings:edit"];
  db.raceCreate = false;
});

describe("GET/PUT /api/settings/file-merge", () => {
  it("nothing saved yet → the defaults, with no saved time", async () => {
    const r = await settingsRoute.GET();
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ settings: MERGE_SETTINGS_DEFAULTS, updatedAt: null });
  });
  it("reading needs settings:view; saving needs settings:edit", async () => {
    db.perms = [];
    expect((await settingsRoute.GET()).status).toBe(403);
    db.perms = ["settings:view"];
    expect((await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS, updatedAtAtLoad: null }))).status).toBe(403);
    expect(db.t.merge_settings ?? []).toHaveLength(0);
  });
  it("the first save creates the one row; the next save must name the time it loaded", async () => {
    const first = await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 14 }, updatedAtAtLoad: null }));
    expect(first.status).toBe(200);
    const saved = await json(first);
    expect((saved.settings as Row).rangeDays).toBe(14);
    expect(db.t.merge_settings).toHaveLength(1);
    expect(db.t.merge_settings[0].id).toBe("default");

    const second = await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 21 }, updatedAtAtLoad: saved.updatedAt }));
    expect(second.status).toBe(200);
    expect(db.t.merge_settings[0].rangeDays).toBe(21);
    const got = await json(await settingsRoute.GET());
    expect(got.updatedAt).toBe((await json(second)).updatedAt);
  });
  it("card #631: a dedicated column can be left out of the import; any other id is refused (400)", async () => {
    const ok = await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, importStaffColumns: false, skipDedicatedIds: ["card"] }, updatedAtAtLoad: null }));
    expect(ok.status).toBe(200);
    expect(db.t.merge_settings[0]).toMatchObject({ importStaffColumns: false, skipDedicatedIds: ["card"] });
    const at = (await json(ok)).updatedAt;
    for (const id of ["d", "gone"]) {
      const r = await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, skipDedicatedIds: [id] }, updatedAtAtLoad: at }));
      expect(r.status).toBe(400);
    }
    expect(db.t.merge_settings[0].skipDedicatedIds).toEqual(["card"]);
  });
  it("a page loaded before someone else saved is refused (409), and nothing changes", async () => {
    const a = await json(await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS, updatedAtAtLoad: null })));
    await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 7 }, updatedAtAtLoad: a.updatedAt }));
    const stale = await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 99 }, updatedAtAtLoad: a.updatedAt }));
    expect(stale.status).toBe(409);
    expect(db.t.merge_settings[0].rangeDays).toBe(7);
  });
  it("a page that saw no row is refused once a row exists", async () => {
    await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS, updatedAtAtLoad: null }));
    expect((await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 3 }, updatedAtAtLoad: null }))).status).toBe(409);
  });
  it("two first saves at once: the loser gets 409, not a 500", async () => {
    db.raceCreate = true;
    expect((await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS, updatedAtAtLoad: null }))).status).toBe(409);
  });
  it("refuses a bad setting (400), a missing body and a bad saved time", async () => {
    expect((await settingsRoute.PUT(req({ settings: { ...MERGE_SETTINGS_DEFAULTS, rangeDays: 0 }, updatedAtAtLoad: null }))).status).toBe(400);
    expect((await settingsRoute.PUT(req())).status).toBe(400);
    expect((await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS, updatedAtAtLoad: "yesterday" }))).status).toBe(400);
    expect((await settingsRoute.PUT(req({ settings: MERGE_SETTINGS_DEFAULTS }))).status).toBe(400);
    expect(db.t.merge_settings ?? []).toHaveLength(0);
  });
  it("a stored value no longer valid reads as its default, one field at a time", async () => {
    db.t.merge_settings = [{ ...MERGE_SETTINGS_DEFAULTS, id: "default", rangeDays: 9, rangeRule: "fortnight", updatedAt: new Date(5) }];
    const s = (await json(await settingsRoute.GET())).settings as Row;
    expect(s.rangeDays).toBe(9);
    expect(s.rangeRule).toBe(MERGE_SETTINGS_DEFAULTS.rangeRule);
  });
});

const layoutBody = {
  name: "MD schedule",
  headers: ["DATE", "AB", "CARD"],
  columns: { AB: { kind: "staff", staffId: "s1" }, CARD: { kind: "ded", shiftTypeId: "card" } },
  dateCol: 0,
  csvDelimiter: null,
  csvEncoding: null,
};

describe("/api/settings/file-merge/layouts", () => {
  it("saves a layout against what YoSched has now, and lists it", async () => {
    const r = await layoutsRoute.POST(req(layoutBody));
    expect(r.status).toBe(201);
    const l = (await json(r)).layout as Row;
    expect(l.name).toBe("MD schedule");
    const list = (await json(await layoutsRoute.GET())).layouts as Row[];
    expect(list.map((x) => x.id)).toEqual([l.id]);
    expect(list[0].columns).toEqual({ AB: { kind: "staff", staffId: "s1" }, CARD: { kind: "ded", shiftTypeId: "card" } });
  });
  it("a shift without its own column, or an unknown person, is not a target", async () => {
    expect((await layoutsRoute.POST(req({ ...layoutBody, columns: { D: { kind: "ded", shiftTypeId: "d" } } }))).status).toBe(400);
    expect((await layoutsRoute.POST(req({ ...layoutBody, columns: { X: { kind: "staff", staffId: "gone" } } }))).status).toBe(400);
    expect(db.t.merge_layouts ?? []).toHaveLength(0);
  });
  it("count and combined columns are targets", async () => {
    const r = await layoutsRoute.POST(req({ ...layoutBody, columns: { "#": { kind: "count", countId: "cnt1" }, OTHER: { kind: "agg", aggId: "agg1" } } }));
    expect(r.status).toBe(201);
  });
  it("a second layout with the same name is refused (409)", async () => {
    await layoutsRoute.POST(req(layoutBody));
    expect((await layoutsRoute.POST(req(layoutBody))).status).toBe(409);
  });
  it("edits name the time they loaded; a stale edit is refused and nothing changes", async () => {
    const l = (await json(await layoutsRoute.POST(req(layoutBody)))).layout as Row;
    const ok = await layoutRoute.PUT(req({ ...layoutBody, name: "MD v2", updatedAtAtLoad: l.updatedAt }), ctx(l.id as string));
    expect(ok.status).toBe(200);
    const stale = await layoutRoute.PUT(req({ ...layoutBody, name: "MD v3", updatedAtAtLoad: l.updatedAt }), ctx(l.id as string));
    expect(stale.status).toBe(409);
    expect(db.t.merge_layouts[0].name).toBe("MD v2");
  });
  it("editing a layout that was deleted → 404", async () => {
    expect((await layoutRoute.PUT(req({ ...layoutBody, updatedAtAtLoad: new Date(1).toISOString() }), ctx("nope"))).status).toBe(404);
  });
  it("deleting a layout leaves the files that used it, without a layout", async () => {
    const l = (await json(await layoutsRoute.POST(req(layoutBody)))).layout as Row;
    await filesRoute.POST(req({ name: "Shared MD schedule", layoutId: l.id }));
    const r = await layoutRoute.DELETE(req({ updatedAtAtLoad: l.updatedAt }), ctx(l.id as string));
    expect(r.status).toBe(200);
    expect(db.t.merge_layouts).toHaveLength(0);
    expect(db.t.merge_files[0].layoutId).toBeNull();
  });
  it("deleting from a page loaded before an edit is refused (409); a delete must name its version", async () => {
    const l = (await json(await layoutsRoute.POST(req(layoutBody)))).layout as Row;
    await layoutRoute.PUT(req({ ...layoutBody, name: "MD v2", updatedAtAtLoad: l.updatedAt }), ctx(l.id as string));
    expect((await layoutRoute.DELETE(req({ updatedAtAtLoad: l.updatedAt }), ctx(l.id as string))).status).toBe(409);
    expect((await layoutRoute.DELETE(req(), ctx(l.id as string))).status).toBe(400);
    expect(db.t.merge_layouts).toHaveLength(1);
  });
  it("every change needs settings:edit", async () => {
    db.perms = ["settings:view"];
    expect((await layoutsRoute.POST(req(layoutBody))).status).toBe(403);
    expect((await layoutRoute.DELETE(req(), ctx("x"))).status).toBe(403);
    expect((await layoutRoute.PUT(req(layoutBody), ctx("x"))).status).toBe(403);
  });
});

describe("/api/settings/file-merge/files", () => {
  it("names a file once; lists how many agreed values it holds", async () => {
    const r = await filesRoute.POST(req({ name: "  Shared   MD schedule ", layoutId: null }));
    expect(r.status).toBe(201);
    const f = (await json(r)).file as Row;
    expect(f.name).toBe("Shared MD schedule");
    db.t.merge_baselines = [{ id: "b1", fileId: f.id, staffId: "s1", date: new Date(0), value: null }];
    const list = (await json(await filesRoute.GET())).files as Row[];
    expect(list).toEqual([expect.objectContaining({ id: f.id, name: "Shared MD schedule", layoutId: null, agreedCount: 1 })]);
  });
  it.each([
    ["no name", { name: "  ", layoutId: null }],
    ["a long name", { name: "x".repeat(FILE_NAME_MAX + 1), layoutId: null }],
    ["a layout that is gone", { name: "F", layoutId: "nope" }],
    ["a layout id that is not text", { name: "F", layoutId: 5 }],
  ])("refuses %s", async (_w, body) => {
    expect((await filesRoute.POST(req(body))).status).toBe(400);
    expect(db.t.merge_files ?? []).toHaveLength(0);
  });
  it("a name already used → 409", async () => {
    await filesRoute.POST(req({ name: "F", layoutId: null }));
    expect((await filesRoute.POST(req({ name: "F", layoutId: null }))).status).toBe(409);
  });
  it("renaming names the time it loaded; stale → 409; gone → 404", async () => {
    const f = (await json(await filesRoute.POST(req({ name: "F", layoutId: null })))).file as Row;
    expect((await fileRoute.PUT(req({ name: "G", layoutId: null, updatedAtAtLoad: f.updatedAt }), ctx(f.id as string))).status).toBe(200);
    expect((await fileRoute.PUT(req({ name: "H", layoutId: null, updatedAtAtLoad: f.updatedAt }), ctx(f.id as string))).status).toBe(409);
    expect(db.t.merge_files[0].name).toBe("G");
    expect((await fileRoute.PUT(req({ name: "H", layoutId: null, updatedAtAtLoad: f.updatedAt }), ctx("nope"))).status).toBe(404);
  });
  it("forgetting a file deletes its agreed values with it", async () => {
    const f = (await json(await filesRoute.POST(req({ name: "F", layoutId: null })))).file as Row;
    db.t.merge_baselines = [{ id: "b1", fileId: f.id, staffId: "s1", date: new Date(0), value: "d" }, { id: "b2", fileId: "other", staffId: "s1", date: new Date(0), value: "d" }];
    expect((await fileRoute.DELETE(req({ updatedAtAtLoad: f.updatedAt }), ctx(f.id as string))).status).toBe(200);
    expect(db.t.merge_files).toHaveLength(0);
    expect(db.t.merge_baselines.map((b) => b.id)).toEqual(["b2"]);
  });
  it("forgetting from a page loaded before a rename is refused (409); the file and its values stay", async () => {
    const f = (await json(await filesRoute.POST(req({ name: "F", layoutId: null })))).file as Row;
    await fileRoute.PUT(req({ name: "G", layoutId: null, updatedAtAtLoad: f.updatedAt }), ctx(f.id as string));
    db.t.merge_baselines = [{ id: "b1", fileId: f.id, staffId: "s1", date: new Date(0), value: "d" }];
    expect((await fileRoute.DELETE(req({ updatedAtAtLoad: f.updatedAt }), ctx(f.id as string))).status).toBe(409);
    expect(db.t.merge_files).toHaveLength(1);
    expect(db.t.merge_baselines).toHaveLength(1);
  });
  it("a delete must name the version it loaded (400); one already gone is fine", async () => {
    const f = (await json(await filesRoute.POST(req({ name: "F", layoutId: null })))).file as Row;
    expect((await fileRoute.DELETE(req(), ctx(f.id as string))).status).toBe(400);
    expect((await fileRoute.DELETE(req({ updatedAtAtLoad: null }), ctx(f.id as string))).status).toBe(400);
    expect(db.t.merge_files).toHaveLength(1);
    expect((await fileRoute.DELETE(req({ updatedAtAtLoad: f.updatedAt }), ctx("gone"))).status).toBe(200);
  });
  it("every change needs settings:edit", async () => {
    db.perms = ["settings:view"];
    expect((await filesRoute.POST(req({ name: "F", layoutId: null }))).status).toBe(403);
    expect((await fileRoute.DELETE(req(), ctx("x"))).status).toBe(403);
  });
});

describe("/api/settings/file-merge/aliases", () => {
  it("replaces a person's other names, under one lock, and lists them by person", async () => {
    db.t.merge_staff_aliases = [{ id: "a0", staffId: "s1", alias: "Old", normalized: "OLD" }];
    const r = await aliasesRoute.PUT(req({ staffId: "s1", aliases: ["Dr Baker", " annie "], aliasesAtLoad: ["Old"] }));
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ staffId: "s1", aliases: ["Dr Baker", "annie"] });
    expect(db.locks.some((l) => /pg_advisory_xact_lock/.test(l))).toBe(true);
    expect((await json(await aliasesRoute.GET())).aliases).toEqual({ s1: ["Dr Baker", "annie"] });
  });
  it("another person's initials, name or other name is refused and nothing changes", async () => {
    db.t.merge_staff_aliases = [{ id: "a0", staffId: "s2", alias: "Dr Dunn", normalized: "DR DUNN" }];
    for (const bad of ["cd", "Cy Dunn", "dr dunn"]) {
      expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: [bad], aliasesAtLoad: [] }))).status).toBe(400);
    }
    expect(db.t.merge_staff_aliases.map((a) => a.alias)).toEqual(["Dr Dunn"]);
  });
  it("a column header of the file is refused: a list or count label, a dedicated code, the date header (card #628)", async () => {
    db.t.print_aggregate_columns = [{ id: "ag1", label: "OTHER" }];
    db.t.count_columns = [{ id: "cc1", label: "" }];
    db.t.shift_types = [{ id: "icu", code: "ICU", dedicatedColumn: true }, { id: "or", code: "OR", dedicatedColumn: false }];
    db.t.merge_staff_aliases = [];
    for (const bad of ["other", "#", "Icu", "date"]) {
      const r = await aliasesRoute.PUT(req({ staffId: "s1", aliases: [bad], aliasesAtLoad: [] }));
      expect(r.status, bad).toBe(400);
      expect((await json(r)).error, bad).toMatch(/is the name of a column in the file/);
    }
    expect(db.t.merge_staff_aliases).toHaveLength(0);
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: ["CWr", "or"], aliasesAtLoad: [] }))).status).toBe(200);
  });
  it("an empty list clears them; an unknown person is refused", async () => {
    db.t.merge_staff_aliases = [{ id: "a0", staffId: "s1", alias: "Old", normalized: "OLD" }];
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: [], aliasesAtLoad: ["Old"] }))).status).toBe(200);
    expect(db.t.merge_staff_aliases).toHaveLength(0);
    expect((await aliasesRoute.PUT(req({ staffId: "gone", aliases: ["X"], aliasesAtLoad: [] }))).status).toBe(400);
  });
  it("a staffId that is not text is refused", async () => {
    expect((await aliasesRoute.PUT(req({ staffId: 5, aliases: [], aliasesAtLoad: [] }))).status).toBe(400);
  });
  it("a page that loaded another list for the person is refused (409), and nothing changes", async () => {
    db.t.merge_staff_aliases = [{ id: "a0", staffId: "s1", alias: "Added elsewhere", normalized: "ADDED ELSEWHERE" }];
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: ["Mine"], aliasesAtLoad: [] }))).status).toBe(409);
    expect(db.t.merge_staff_aliases.map((a) => a.alias)).toEqual(["Added elsewhere"]);
  });
  it("the list the page loaded must be sent (400 without it)", async () => {
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: [] }))).status).toBe(400);
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: [], aliasesAtLoad: [5] }))).status).toBe(400);
  });
  it("reading needs settings:view; saving needs settings:edit", async () => {
    db.perms = [];
    expect((await aliasesRoute.GET()).status).toBe(403);
    db.perms = ["settings:view"];
    expect((await aliasesRoute.PUT(req({ staffId: "s1", aliases: [] }))).status).toBe(403);
  });
});

describe("/api/settings/file-merge/code-aliases (card #629 slice 2)", () => {
  const put = (body: unknown) => codeAliasesRoute.PUT(req(body));
  it("replaces a shift type's other codes, under one lock, and lists them by shift type", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "Old", normalized: "OLD" }];
    const r = await put({ shiftTypeId: "d", aliases: ["Day shift", " dy "], aliasesAtLoad: ["Old"] });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ shiftTypeId: "d", aliases: ["Day shift", "dy"] });
    expect(db.locks.some((l) => /pg_advisory_xact_lock/.test(l) && l.includes("merge-code-aliases"))).toBe(true);
    expect((await json(await codeAliasesRoute.GET())).aliases).toEqual({ d: ["Day shift", "dy"] });
  });
  it("a real code (any case) or another shift's other code is refused, and nothing changes", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "card", alias: "Cardiac", normalized: "CARDIAC" }];
    for (const bad of ["card", "CARDIAC", "d"]) expect((await put({ shiftTypeId: "d", aliases: [bad], aliasesAtLoad: [] })).status).toBe(400);
    expect(db.t.merge_code_aliases.map((a) => a.alias)).toEqual(["Cardiac"]);
  });
  it("a deleted shift type's other codes are released by the next save, and can be reused (review #3726)", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "gone", alias: "Preop", normalized: "PREOP" }];
    expect((await json(await codeAliasesRoute.GET())).aliases).toEqual({});
    const r = await put({ shiftTypeId: "d", aliases: ["PREOP"], aliasesAtLoad: [] });
    expect(r.status).toBe(200);
    expect(db.t.merge_code_aliases.map((a) => [a.shiftTypeId, a.normalized])).toEqual([["d", "PREOP"]]);
  });
  it("a page that loaded another list is refused (409); an unknown shift type is refused (400)", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "Elsewhere", normalized: "ELSEWHERE" }];
    expect((await put({ shiftTypeId: "d", aliases: ["Mine"], aliasesAtLoad: [] })).status).toBe(409);
    expect(db.t.merge_code_aliases.map((a) => a.alias)).toEqual(["Elsewhere"]);
    expect((await put({ shiftTypeId: "nope", aliases: ["X1"], aliasesAtLoad: [] })).status).toBe(400);
  });
  it("a malformed body is refused (400)", async () => {
    expect((await put({ shiftTypeId: 5, aliases: [], aliasesAtLoad: [] })).status).toBe(400);
    expect((await put({ shiftTypeId: "d", aliases: "A", aliasesAtLoad: [] })).status).toBe(400);
    expect((await put({ shiftTypeId: "d", aliases: [] })).status).toBe(400);
  });
  it("reading needs settings:view; saving needs settings:edit", async () => {
    db.perms = [];
    expect((await codeAliasesRoute.GET()).status).toBe(403);
    db.perms = ["settings:view"];
    expect((await put({ shiftTypeId: "d", aliases: [], aliasesAtLoad: [] })).status).toBe(403);
  });
});

// Card #993 P3b: "Merge with a file" remembers one pairing at a time, and moves a remembered one.
describe("/api/settings/file-merge/pairing (card #993 P3b)", () => {
  const put = (body: unknown) => pairingRoute.PUT(req(body));
  const codes = () => (db.t.merge_code_aliases ?? []).map((a) => [a.shiftTypeId, a.alias, a.normalized]);
  const names = () => (db.t.merge_staff_aliases ?? []).map((a) => [a.staffId, a.alias, a.normalized]);
  it("remembers a new code under the code lock; the Settings list then shows it", async () => {
    const r = await put({ kind: "code", text: " Pre  op ", to: "d", expect: null });
    expect(r.status).toBe(200);
    expect(codes()).toEqual([["d", "Pre op", "PRE OP"]]);
    expect(db.locks.some((l) => /pg_advisory_xact_lock/.test(l) && l.includes("merge-code-aliases"))).toBe(true);
    expect((await json(await codeAliasesRoute.GET())).aliases).toEqual({ d: ["Pre op"] });
  });
  it("moves a remembered code to another shift: one row, the new shift, the old one keeps its others", async () => {
    db.t.shift_types.push({ id: "e", code: "E", dedicatedColumn: false });
    db.t.merge_code_aliases = [
      { id: "c0", shiftTypeId: "d", alias: "PREOP", normalized: "PREOP" },
      { id: "c1", shiftTypeId: "d", alias: "Day", normalized: "DAY" },
    ];
    expect((await put({ kind: "code", text: "preop", to: "e", expect: "d" })).status).toBe(200);
    expect(codes()).toEqual([["d", "Day", "DAY"], ["e", "preop", "PREOP"]]);
  });
  it("forgets a remembered code (to: null)", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "PREOP", normalized: "PREOP" }];
    expect((await put({ kind: "code", text: "PREOP", to: null, expect: "d" })).status).toBe(200);
    expect(codes()).toEqual([]);
  });
  it("a page that expected another owner is refused (409) and nothing changes", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "PREOP", normalized: "PREOP" }];
    expect((await put({ kind: "code", text: "PREOP", to: "card", expect: null })).status).toBe(409);
    expect((await put({ kind: "code", text: "PREOP", to: "card", expect: "card" })).status).toBe(409);
    expect((await put({ kind: "code", text: "NEW", to: "d", expect: "card" })).status).toBe(409);
    expect(codes()).toEqual([["d", "PREOP", "PREOP"]]);
  });
  it("the same pairing again changes nothing", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "PREOP", normalized: "PREOP" }];
    expect((await put({ kind: "code", text: "preop", to: "d", expect: "d" })).status).toBe(200);
    expect(codes()).toEqual([["d", "PREOP", "PREOP"]]);
  });
  it("a shift's own code, a text over the limit, or an unknown shift is refused (400), nothing written", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "d", alias: "PREOP", normalized: "PREOP" }];
    expect((await put({ kind: "code", text: "card", to: "d", expect: null })).status).toBe(400);
    expect((await put({ kind: "code", text: "X".repeat(200), to: "d", expect: null })).status).toBe(400);
    expect((await put({ kind: "code", text: "PREOP", to: "nope", expect: "d" })).status).toBe(400);
    expect(codes()).toEqual([["d", "PREOP", "PREOP"]]);
  });
  it("a deleted shift type's code is free: expect null takes it", async () => {
    db.t.merge_code_aliases = [{ id: "c0", shiftTypeId: "gone", alias: "PREOP", normalized: "PREOP" }];
    expect((await put({ kind: "code", text: "PREOP", to: "d", expect: null })).status).toBe(200);
    expect(codes()).toEqual([["d", "PREOP", "PREOP"]]);
  });
  it("remembers and moves a name under the name lock", async () => {
    expect((await put({ kind: "name", text: "Dr Baker", to: "s1", expect: null })).status).toBe(200);
    expect(db.locks.some((l) => /pg_advisory_xact_lock/.test(l) && l.includes("merge-aliases"))).toBe(true);
    expect(names()).toEqual([["s1", "Dr Baker", "DR BAKER"]]);
    expect((await put({ kind: "name", text: "dr baker", to: "s2", expect: "s1" })).status).toBe(200);
    expect(names()).toEqual([["s2", "dr baker", "DR BAKER"]]);
    expect((await put({ kind: "name", text: "DR BAKER", to: null, expect: "s2" })).status).toBe(200);
    expect(names()).toEqual([]);
  });
  it("a name that is another person's initials or name, or a header of the file, is refused (400)", async () => {
    for (const text of ["CD", "cy dunn", "CARD", "OTHER", "#"]) {
      expect((await put({ kind: "name", text, to: "s1", expect: null })).status, text).toBe(400);
    }
    expect(names()).toEqual([]);
  });
  it("a name remembered for two people (older data) is refused, nothing changes", async () => {
    db.t.merge_staff_aliases = [
      { id: "a0", staffId: "s1", alias: "Doc", normalized: "DOC" },
      { id: "a1", staffId: "s2", alias: "Doc", normalized: "DOC" },
    ];
    const r = await put({ kind: "name", text: "Doc", to: "s1", expect: "s1" });
    expect(r.status).toBe(400);
    expect((await json(r)).error).toMatch(/more than one person/);
    expect(names()).toHaveLength(2);
  });
  it("a name kept for someone no longer on the staff list is free, and dropped when taken", async () => {
    db.t.merge_staff_aliases = [{ id: "a0", staffId: "gone", alias: "Doc", normalized: "DOC" }];
    expect((await put({ kind: "name", text: "Doc", to: "s1", expect: null })).status).toBe(200);
    expect(names()).toEqual([["s1", "Doc", "DOC"]]);
  });
  it("a malformed body is refused (400); expect must be sent", async () => {
    for (const b of [
      { kind: "other", text: "A", to: "d", expect: null },
      { kind: "code", text: "", to: "d", expect: null },
      { kind: "code", text: 5, to: "d", expect: null },
      { kind: "code", text: "A", to: 5, expect: null },
      { kind: "code", text: "A", to: "", expect: null },
      { kind: "code", text: "A", to: "d" },
      { kind: "code", text: "A", to: "d", expect: 5 },
    ]) expect((await put(b)).status, JSON.stringify(b)).toBe(400);
    expect(codes()).toEqual([]);
  });
  it("needs settings:edit", async () => {
    db.perms = ["settings:view"];
    expect((await put({ kind: "code", text: "PREOP", to: "d", expect: null })).status).toBe(403);
    expect(codes()).toEqual([]);
  });
});
