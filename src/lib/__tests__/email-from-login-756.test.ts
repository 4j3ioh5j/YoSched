import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #756: the test email and a request's confirmation went to the schedule's users.email, which only
// the first schedule held (a copy, retired by card #753 slice B). Both now send to the login's address,
// in any schedule: here the users row has no email at all.

const sent: { to: string }[] = [];
const login = { id: "l1", email: "user-1@example.com", name: "Pat" };
const userRow = { id: "u1", loginId: "l1", name: "Pat", email: null };

vi.mock("@/lib/email", async (orig) => ({
  ...(await orig<typeof import("@/lib/email")>()),
  isEmailConfigured: () => true,
  sendSmtpMail: vi.fn(async (_c: unknown, m: { to: string }) => { sent.push({ to: m.to }); }),
}));
vi.mock("@/lib/directory/logins", () => ({ getLogin: vi.fn(async (id: string) => (id === login.id ? login : null)) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    emailSettings: { findUnique: async () => ({ enabled: true, host: "smtp.example.com", port: 587, secure: false, username: "u", password: "p", fromAddress: "user-9@example.com" }) },
    // Mirrors Prisma: only the selected fields come back.
    user: { findUnique: async ({ select }: { select: Record<string, boolean> }) => Object.fromEntries(Object.keys(select).map((k) => [k, (userRow as Record<string, unknown>)[k]])) },
    staff: { findUnique: async () => ({ name: "Pat" }) },
    schedulingPreferences: { findFirst: async () => ({ dateFormat: "MMMM D, YYYY", timeZone: "UTC" }) },
    shiftType: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ userId: "u1", loginId: "l1", isServerAdmin: false }) }));
vi.mock("@/lib/write-gate", () => ({ gated: (h: unknown) => h }));

beforeEach(() => { sent.length = 0; });

describe("card #756: emails go to the login's address", () => {
  it("the test email", async () => {
    const { POST } = await import("@/app/api/settings/email/test/route");
    const res = await (POST as () => Promise<Response>)();
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ to: "user-1@example.com" }]);
  });

  it("a request's confirmation", async () => {
    const { sendConfirmationEmail } = await import("@/lib/request-confirmation-email");
    const d = new Date("2026-12-10T00:00:00Z");
    await sendConfirmationEmail({ id: "r1", staffId: "s1", kind: "off", shiftTypeIds: [], leaveShiftTypeId: null, strength: "hard", startDate: d, endDate: d, receivedAt: d } as never, "u1");
    expect(sent).toEqual([{ to: "user-1@example.com" }]);
  });

  it("no login address: nothing is sent", async () => {
    const { getLogin } = await import("@/lib/directory/logins");
    vi.mocked(getLogin).mockResolvedValueOnce({ ...login, email: null } as never);
    const { sendConfirmationEmail } = await import("@/lib/request-confirmation-email");
    const d = new Date("2026-12-10T00:00:00Z");
    await sendConfirmationEmail({ id: "r2", staffId: "s1", kind: "off", shiftTypeIds: [], leaveShiftTypeId: null, strength: "hard", startDate: d, endDate: d, receivedAt: d } as never, "u1");
    expect(sent).toEqual([]);
  });
});
