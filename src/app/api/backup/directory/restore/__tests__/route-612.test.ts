import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S2c: only a server administrator replaces the logins; REPLACE confirms; a refusal
// that depends on the server's state (no usable administrator, the caller locked out) is a 409.
const st = vi.hoisted(() => ({ serverAdmin: false, calls: [] as unknown[][], fail: null as Error | null }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => ({ error: null, isServerAdmin: st.serverAdmin, loginId: "lcaller", actor: { loginId: "lcaller", sv: 4, ep: "e1" } }) }));
vi.mock("@/lib/write-gate", () => ({ exclusiveRoute: (h: unknown) => h }));
vi.mock("@/lib/backup/auto-service", () => ({ AutoConflictError: class extends Error {} }));
vi.mock("@/lib/backup/service", async () => {
  const { BackupFileError } = await import("@/lib/backup/format");
  return {
    MAX_UPLOAD_BYTES: 1024 * 1024, NotEmptyError: class extends Error {}, BackupFileError,
    restoreDirectory: async (...a: unknown[]) => {
      st.calls.push(a);
      if (st.fail) throw st.fail;
      return { logins: 2, linksSet: 3, unlinked: 1, skippedLinks: 0, safetyFile: "pre-restore-x.yosched-backup" };
    },
  };
});

import { POST } from "../route";
import { BackupConflictError, BackupFileError } from "@/lib/backup/format";

const req = (confirm = "REPLACE") => {
  const fd = new FormData();
  fd.set("file", new Blob([new Uint8Array([1, 2, 3])]), "f.yosched-backup");
  fd.set("passphrase", "long enough passphrase");
  fd.set("confirm", confirm);
  return new Request("http://t/api/backup/directory/restore", { method: "POST", body: fd });
};

beforeEach(() => { st.serverAdmin = false; st.calls = []; st.fail = null; });

describe("POST /api/backup/directory/restore", () => {
  it("refuses anyone who is not a server administrator (403, nothing restored)", async () => {
    expect((await POST(req())).status).toBe(403);
    expect(st.calls).toHaveLength(0);
  });
  it("needs REPLACE typed (400, nothing restored)", async () => {
    st.serverAdmin = true;
    expect((await POST(req("replace"))).status).toBe(400);
    expect(st.calls).toHaveLength(0);
  });
  it("restores for a server administrator, as the signed-in login, and reports the counts", async () => {
    st.serverAdmin = true;
    const r = await POST(req());
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, logins: 2, linksSet: 3, unlinked: 1, safetyFile: "pre-restore-x.yosched-backup" });
    // Card #753: the session's claims, rechecked inside the restore's transaction.
    expect(st.calls[0][3]).toEqual({ loginId: "lcaller", sv: 4, ep: "e1" });
  });
  it("a refusal from the server's state is a 409; a bad file a 422", async () => {
    st.serverAdmin = true;
    st.fail = new BackupConflictError("would leave no server administrator");
    expect((await POST(req())).status).toBe(409);
    st.fail = new BackupFileError("This is a schedule backup, not a logins backup.");
    expect((await POST(req())).status).toBe(422);
  });
});
