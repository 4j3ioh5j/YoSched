import { describe, it, expect, vi } from "vitest";

// Card #612 S3a (REVIEW #4055 follow-up): a page under an address that names no schedule shows the
// not-found page. Before, the resolver's NoScheduleError escaped getPageSession unhandled.

const st = vi.hoisted(() => ({ err: null as Error | null }));
vi.mock("next/navigation", () => ({
  redirect: (u: string) => { throw new Error(`redirect:${u}`); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "l1", sv: 1, ep: "E1" } }) }));
vi.mock("@/lib/auth-epoch", () => ({ getEpoch: async () => "E1" }));
vi.mock("@/lib/directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("@/lib/directory/logins", () => ({ getLogin: async () => ({ id: "l1", sessionVersion: 1, isServerAdmin: false, mustChangePassword: false, totpEnabled: false }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: async () => { throw st.err; } } } }));

import { getPageSession } from "@/lib/auth-guard";
import { NoScheduleError } from "@/lib/schedule-context";

describe("getPageSession, unknown schedule", () => {
  it("an address naming no schedule is not found", async () => {
    st.err = new NoScheduleError("This schedule was not found");
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
  });
  it("any other error still surfaces", async () => {
    st.err = new Error("database down");
    await expect(getPageSession("schedule:view")).rejects.toThrow("database down");
  });
});
