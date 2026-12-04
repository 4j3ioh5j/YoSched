import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

// Card #319: the switch. Turning it ON needs settings:edit and a caller who has two-factor
// set up (so an admin can't lock themselves into setup-only); OFF always works. GET reports it
// with how many active logins haven't set two-factor up yet.
const st = vi.hoisted(() => ({
  guard: null as unknown,
  perm: [] as unknown[],
  me: { totpEnabled: true } as { totpEnabled: boolean } | null,
  writes: [] as unknown[],
  pending: 3,
  required: false,
}));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p: unknown) => { st.perm.push(p); return st.guard; },
  isTotpRequired: async () => st.required,
}));
vi.mock("@/lib/directory/logins", () => ({
  getLogin: async () => st.me,
  getLogins: async () => new Map(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // Card #612 S2: three active rows with logins, none enrolled (two-factor state is the login's).
    user: { findMany: async () => Array.from({ length: st.pending }, (_, i) => ({ loginId: `l${i}` })) },
    schedulingPreferences: { upsert: async (a: unknown) => { st.writes.push(a); return {}; } },
  },
}));

import { GET, PUT } from "../route";

const ok = { error: null, session: { user: { id: "u1" } }, userId: "row1", loginId: "u1" };
const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
beforeEach(() => { st.guard = ok; st.perm = []; st.me = { totpEnabled: true }; st.writes = []; st.required = false; });

describe("/api/settings/require-totp (card #319)", () => {
  it("GET needs users:view and reports the switch and the pending count", async () => {
    st.required = true;
    const r = await GET();
    expect(st.perm[0]).toBe("users:view");
    expect(await r.json()).toEqual({ requireTotp: true, pendingLogins: 3 });
  });

  it("card #612 S3a: PUT is gone (410): the switch moved to the server security settings; nothing is written", async () => {
    for (const body of [{ requireTotp: true }, { requireTotp: false }, { requireTotp: "yes" }]) {
      const r = await (PUT as unknown as (r: NextRequest) => Promise<Response>)(req(body));
      expect(r.status).toBe(410);
      expect((await r.json()).error).toMatch(/moved to server security settings/);
    }
    expect(st.writes).toHaveLength(0);
    expect(st.perm).toHaveLength(0);
  });
});
