import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { db } from "@/lib/__tests__/fake-prisma";
import { hashSnapshot } from "@/lib/versions";
import { EXPORT_RANGE_MAX } from "@/lib/export-scope";

// Card #655: an export may cover up to 24 whole months, across years. The version save
// before it takes the same cap, still in ONE transaction: one stale month saves nothing.

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("@/lib/__tests__/fake-prisma")).prisma }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, userId: "u1", permissions: ["schedule:edit"], staffId: null, session: { user: { id: "u1" } } }),
}));

import { POST as ensure } from "../ensure/route";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const span = (n: number) => Array.from({ length: n }, (_, i) => ({ year: 2026 + Math.floor((i + 6) / 12), month: (i + 6) % 12 }));
const BLANK = hashSnapshot([]);

beforeEach(() => {
  db.reset();
  db.seed([{ staffId: "s1", date: "2027-02-10", shiftTypeId: "orc" }]);
});

describe("POST /api/versions/ensure with a range (card #655)", () => {
  it("the cap is the export range cap", () => {
    expect(EXPORT_RANGE_MAX).toBe(24);
  });

  it("24 months across a year boundary: one version per month, in one transaction", async () => {
    const months = span(24).map((m) => ({
      ...m,
      expectedHash: m.year === 2027 && m.month === 1 ? hashSnapshot([{ staffId: "s1", date: "2027-02-10", shiftTypeId: "orc", isLocked: false }]) : BLANK,
    }));
    const res = await ensure(req({ kind: "export", comment: "Auto: exported July 2026 to June 2028", months }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.versions).toHaveLength(24);
    expect(db.versions).toHaveLength(24);
    expect(db.txSeq).toBe(1);
    expect(new Set(db.versions.map((v) => `${v.year}-${v.month}`)).size).toBe(24);
  });

  it("25 months is refused without writing", async () => {
    const res = await ensure(req({ kind: "export", comment: "Auto", months: span(25).map((m) => ({ ...m, expectedHash: BLANK })) }));
    expect(res.status).toBe(400);
    expect(db.versions).toEqual([]);
    expect(db.txSeq).toBe(0);
  });

  it("one stale month in 24 saves nothing for any month (409 names it)", async () => {
    const months = span(24).map((m) => ({ ...m, expectedHash: BLANK })); // Feb 2027 has an ORC the browser didn't see
    const res = await ensure(req({ kind: "export", comment: "Auto", months }));
    expect(res.status).toBe(409);
    expect((await res.json()).stale).toEqual([{ year: 2027, month: 1 }]);
    expect(db.versions).toEqual([]);
  });
});
