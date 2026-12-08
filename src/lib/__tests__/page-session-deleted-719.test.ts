import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #719: a page of a deleted schedule (its address, live or retired) shows "This schedule was
// deleted" with a way back to the schedules this login can open (/go?deleted=1), never a 404 or a 500.

const st = vi.hoisted(() => ({ err: null as null | Error }));
vi.mock("next/navigation", () => ({
  redirect: (u: string) => { throw new Error(`redirect:${u}`); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-yosched-schedule": "acme/nights", "x-yosched-rest": "/" }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "l1", sv: 1, ep: "E1" } }) }));
vi.mock("@/lib/auth-epoch", () => ({ getEpoch: async () => "E1" }));
vi.mock("@/lib/directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("@/lib/directory/logins", () => ({ getLogin: async () => ({ id: "l1", sessionVersion: 1, isServerAdmin: false, mustChangePassword: false, totpEnabled: false }) }));
vi.mock("@/lib/directory/addresses", () => ({ movedForwardTarget: async () => null, forwardTarget: async () => null }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: async () => { throw st.err; } } } }));

import { getPageSession } from "@/lib/auth-guard";
import { ScheduleDeletedError, ScheduleErasedError, NoScheduleError } from "@/lib/schedule-context";

beforeEach(() => { st.err = null; });

describe("card #719: getPageSession on a deleted schedule", () => {
  it("redirects to the deleted notice", async () => {
    st.err = new ScheduleDeletedError();
    await expect(getPageSession("schedule:view")).rejects.toThrow("redirect:/go?deleted=1");
  });
  it("card #719 2b: an erased schedule redirects to the erased notice (not the deleted one)", async () => {
    st.err = new ScheduleErasedError();
    await expect(getPageSession("schedule:view")).rejects.toThrow("redirect:/go?erased=1");
  });
  it("card #719 2b: the API answer for an erased schedule is 410 with its own sentence, before and after the gate", async () => {
    const { gated } = await import("@/lib/write-gate");
    const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    const row = { id: "s1", companyId: "c1", companySlug: "acme", slug: "nights", name: "Nights", schemaName: "public", status: "erased" as const, deleted: true, erased: true };
    let ran = 0;
    try {
      setScheduleLoaderForTests(async () => [row]);
      const res = await gated(async () => { ran++; return new Response("ok"); })();
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: "This schedule was erased for good. It can't be restored." });
      expect(ran).toBe(0);
    } finally {
      setScheduleLoaderForTests(null);
    }
  });
  it("an address that names nothing is still not found", async () => {
    st.err = new NoScheduleError("This schedule was not found");
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
  });
  it("the API answer for a deleted schedule is 410 with the plain sentence", async () => {
    const { gated } = await import("@/lib/write-gate");
    const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    const row = { id: "s1", companyId: "c1", companySlug: "acme", slug: "nights", name: "Nights", schemaName: "public", status: "ready" as const };
    let ran = 0;
    try {
      // The address names a deleted schedule: refused before the handler runs.
      setScheduleLoaderForTests(async () => [{ ...row, deleted: true }]);
      const res = await gated(async () => { ran++; return new Response("ok"); })();
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: "This schedule was deleted." });
      expect(ran).toBe(0);
      // Deleted while the handler ran (the work says so): the same answer.
      setScheduleLoaderForTests(async () => [row]);
      const res2 = await gated(async () => { throw new ScheduleDeletedError(); })();
      expect(res2.status).toBe(410);
      expect(await res2.json()).toEqual({ error: "This schedule was deleted." });
    } finally {
      setScheduleLoaderForTests(null);
    }
  });
});
