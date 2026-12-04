import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #612 S3a: a schedule request whose login has no users row in THAT schedule is not found
// (404: it doesn't reveal whether the schedule exists); the schedule's permissions reach the
// browser from the schedule's own session, never from the sign-in token.

const st = vi.hoisted(() => ({ row: null as null | Record<string, unknown> }));
vi.mock("../auth", () => ({ auth: async () => ({ user: { id: "l1", sv: 1, ep: "E", secondFactor: "totp" } }) }));
vi.mock("../auth-epoch", () => ({ getEpoch: async () => "E" }));
vi.mock("../directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("../directory/logins", () => ({ getLogin: async () => ({ id: "l1", sessionVersion: 1, isServerAdmin: false, mustChangePassword: false, totpEnabled: true }) }));
vi.mock("../prisma", () => ({ prisma: { user: { findUnique: async () => st.row } } }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("redirect"); } }));

import { getSession } from "../auth-guard";

beforeEach(() => { st.row = null; });

describe("card #612 S3a: access to the schedule in the address", () => {
  it("no users row in this schedule → 404", async () => {
    const r = await getSession();
    expect(r.error?.status).toBe(404);
  });
  it("an inactive row → 401 (as before); an active row → ok", async () => {
    st.row = { id: "u1", isActive: false, staffId: null, group: { permissions: [], level: 1, name: "Staff" } };
    expect((await getSession()).error?.status).toBe(401);
    st.row = { ...st.row, isActive: true };
    expect((await getSession()).error).toBeNull();
  });
});

describe("card #612 S3a: the browser gets the schedule's permissions from the schedule", () => {
  const APP = path.resolve(__dirname, "../../app");
  const read = (f: string) => readFileSync(path.join(APP, f), "utf8");
  it("the header and presence never read permissions or group from the sign-in token", () => {
    for (const f of ["nav-header.tsx", "presence-provider.tsx"]) {
      expect(read(f), f).not.toMatch(/session\?\.user as \{[^}]*(permissions|groupName)/);
    }
    expect(read("nav-header.tsx")).toMatch(/useScheduleInfo\(\)/);
    expect(read("presence-provider.tsx")).toMatch(/canEdit: boolean/);
  });
  it("the schedule's providers render only under a schedule address", () => {
    expect(read("providers.tsx")).not.toMatch(/PresenceProvider|TimeZoneProvider/);
    expect(read("layout.tsx")).toMatch(/address \? <ScheduleShell/);
    expect(read("schedule-providers.tsx")).toMatch(/<TimeZoneProvider>/);
  });
});
