import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S2a r1 (Codex CRITICAL 1): only a server administrator downloads sign-in details.
const st = vi.hoisted(() => ({ serverAdmin: false, built: 0 }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => ({ error: null, isServerAdmin: st.serverAdmin, loginId: "l1" }) }));
vi.mock("@/lib/directory/delete", () => ({ isServerAdminNow: async () => st.serverAdmin }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
// Card #753 E1: the download is the server file.
vi.mock("@/lib/backup/server-backup", () => ({ ServerBackupChangedError: class extends Error {}, createServerBackupFile: async () => { st.built++; return { bytes: Buffer.from("x"), createdAt: new Date("2026-12-03T21:00:00Z"), scheduleIds: [] as string[] }; } }));

import { POST } from "../route";
const req = (body: unknown) => new Request("http://t/api/backup/directory", { method: "POST", body: JSON.stringify(body) });

beforeEach(() => { st.serverAdmin = false; st.built = 0; });

describe("POST /api/backup/directory", () => {
  it("refuses a schedule administrator who is not a server administrator (403, nothing built)", async () => {
    const r = await POST(req({ passphrase: "long enough passphrase" }));
    expect(r.status).toBe(403);
    expect(st.built).toBe(0);
  });
  it("gives a server administrator the encrypted file", async () => {
    st.serverAdmin = true;
    const r = await POST(req({ passphrase: "long enough passphrase" }));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/yosched-server-2026-12-03-21-00/);
  });
});
