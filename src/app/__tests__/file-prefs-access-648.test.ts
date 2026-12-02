import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #648 slice 6: the raw file values waiting on the schedule stay behind their own gate. Live's
// input bundle carries them only for someone who may merge (schedule:edit plus the configured extra
// permission, as GET /api/schedule/merge/pending asks); the Auto Schedule run follows the setting for
// everyone; approval checks and the merge review never use them.

const h = vi.hoisted(() => ({
  permissions: [] as string[],
  settings: null as Record<string, unknown> | null,
  opts: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: {}, permissions: h.permissions }) }));
vi.mock("@/lib/write-gate", () => ({ gated: (f: unknown) => f }));
vi.mock("@/lib/prisma", () => ({ prisma: { mergeSettings: { findUnique: async () => h.settings } } }));
vi.mock("@/lib/build-auto-schedule-input", () => ({
  buildAutoScheduleInput: async (_s: string, _e: string, o: Record<string, unknown>) => { h.opts.push(o); return { staffingRequirements: [] }; },
}));

import { GET } from "../api/auto-schedule/inputs/route";

const get = () => GET({ nextUrl: new URL("http://x/api/auto-schedule/inputs?start=2026-12-01&end=2026-12-31"), headers: new Headers() } as never);
const asked = async () => { h.opts = []; await get(); return h.opts[0]?.fileProposals; };

beforeEach(() => { h.permissions = ["schedule:auto", "requests:view"]; h.settings = null; });

describe("who gets the file values in Live's input (card #648 slice 6)", () => {
  it("someone who may not edit the schedule: not asked for", async () => {
    expect(await asked()).toBe(false);
  });

  it("someone who may edit the schedule (no extra permission set): asked for", async () => {
    h.permissions = [...h.permissions, "schedule:edit"];
    expect(await asked()).toBe(true);
  });

  it("an extra permission is set: only someone who also has it", async () => {
    h.settings = { id: "default", extraPermission: "settings:edit" };
    h.permissions = [...h.permissions, "schedule:edit"];
    expect(await asked()).toBe(false);
    h.permissions = [...h.permissions, "settings:edit"];
    expect(await asked()).toBe(true);
  });
});

describe("the other callers (card #648 slice 6)", () => {
  const src = (p: string) => readFileSync(join(__dirname, p), "utf8");
  it("the Auto Schedule run asks for them for everyone", () => {
    expect(src("../api/auto-schedule/route.ts")).toContain("buildAutoScheduleInput(startDate, endDate, { runMonth, fileProposals: true })");
  });
  it("approval checks and the merge review never ask", () => {
    for (const p of ["../../lib/request-approval-resolve.ts", "../../lib/merge-review-run.ts"]) {
      const s = src(p);
      expect(s, p).toMatch(/buildAutoScheduleInput\(/);
      expect(s, p).not.toContain("fileProposals");
    }
  });
});
