import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

// Card #854: a shift's spacing group. Strict on write (text, at most 30 characters, no control
// characters), stored trimmed with "Main" as ''; a save that doesn't mention it keeps it.

type Shift = Record<string, unknown> & { id: string };
const db = vi.hoisted(() => ({ shifts: [] as Shift[], created: null as Record<string, unknown> | null }));

vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u" } }, userId: "u", permissions: ["settings:edit"], staffId: null }) }));
vi.mock("@/lib/prisma", () => {
  const shiftType = {
    findUnique: async (a: { where: { id: string } }) => { const s = db.shifts.find((x) => x.id === a.where.id); return s ? { ...s } : null; },
    findUniqueOrThrow: async (a: { where: { id: string } }) => ({ ...(db.shifts.find((x) => x.id === a.where.id) ?? { id: a.where.id, ...db.created }) }),
    findFirst: async () => null,
    update: async (a: { where: { id: string }; data: Record<string, unknown> }) => { const s = db.shifts.find((x) => x.id === a.where.id)!; Object.assign(s, a.data); return { ...s }; },
    aggregate: async () => ({ _max: { sortOrder: 3 } }),
    create: async (a: { data: Record<string, unknown> }) => { db.created = a.data; return { id: "new", ...a.data }; },
  };
  const client = { shiftType };
  return { prisma: { ...client, $transaction: async (fn: (tx: typeof client) => Promise<unknown>) => fn(client) } };
});

import { PUT, POST } from "../shift-types/route";
import { SHIFT_TYPE_EDITABLE_FIELDS, shiftFieldsError } from "@/lib/shift-type-fields";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;

beforeEach(() => {
  db.shifts = [{ id: "st-orc", code: "ORC", name: "ORC", spreadOverMonth: true, spreadGroup: "Calls" }];
  db.created = null;
});
  db.created = null;

describe("Spacing group (shift type, card #854)", () => {
  it("is editable (PUT and the activation save share the list)", () => {
    expect(SHIFT_TYPE_EDITABLE_FIELDS).toContain("spreadGroup");
  });

  it("is stored trimmed, its case kept; Main in any case is stored as ''", async () => {
    expect((await PUT(req({ id: "st-orc", spreadGroup: "  ORC only " }))).status).toBe(200);
    expect(db.shifts[0].spreadGroup).toBe("ORC only");
    expect((await PUT(req({ id: "st-orc", spreadGroup: "MAIN" }))).status).toBe(200);
    expect(db.shifts[0].spreadGroup).toBe("");
  });

  it.each(["x".repeat(31), "a\nb", "tab\there", 3, null, true])("rejects %j with 400 and writes nothing", async (bad) => {
    expect((await PUT(req({ id: "st-orc", spreadGroup: bad }))).status).toBe(400);
    expect(db.shifts[0].spreadGroup).toBe("Calls");
  });

  it("a save that doesn't mention it (an older page) keeps it", async () => {
    expect((await PUT(req({ id: "st-orc", name: "ORC long" }))).status).toBe(200);
    expect(db.shifts[0]).toMatchObject({ name: "ORC long", spreadGroup: "Calls" });
  });

  it("a new shift starts in Main; a given name is normalized; a bad one is refused", async () => {
    expect((await POST(req({ code: "NEW", name: "New" }))).status).toBe(200);
    expect(db.created).toMatchObject({ spreadGroup: "" });
    expect((await POST(req({ code: "NEW", name: "New", spreadGroup: " Late " }))).status).toBe(200);
    expect(db.created).toMatchObject({ spreadGroup: "Late" });
    db.created = null;
    expect((await POST(req({ code: "NEW", name: "New", spreadGroup: "x".repeat(40) }))).status).toBe(400);
    expect(db.created).toBeNull();
  });

  it("the shared check covers both shift rules (the activation save uses it)", () => {
    expect(shiftFieldsError({ spreadGroup: "ok", minGapDays: 5 })).toBeNull();
    expect(shiftFieldsError({ spreadGroup: 1 })).toMatch(/Spacing group/);
    expect(shiftFieldsError({ minGapDays: 1 })).toMatch(/2 and 60/);
  });
});
