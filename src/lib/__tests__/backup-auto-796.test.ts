import { describe, it, expect } from "vitest";
import { createWriteGate } from "@/lib/write-gate";
import { autoTick, runAutoBackup, type AutoState, type JobDeps } from "@/lib/backup/auto-job";
import { DEFAULT_AUTO, autoDue, autoHealth, type AutoSettings, type AutoStatus } from "@/lib/backup/auto";
import { WAITING_FOR_SERVER_KEY } from "@/lib/backup/schedule-keys";
import type { PublicKeyInfo } from "@/lib/backup/format";

// Card #796 S2: a schedule's automatic files are locked to the server's key (and its company's, once it has one),
// never to a key of the schedule's own. The job is handed the keys it locks with (AutoState.keys); with none (no
// server key yet), it writes nothing and records why. The server's own job still uses its own key (no keys given).

const server: PublicKeyInfo = { publicKey: "PK-S", keyId: "5555555555555555", keyCreatedAt: "2026-11-17T01:00:00.000Z" };
const company: PublicKeyInfo = { publicKey: "PK-C", keyId: "cccccccccccccccc", keyCreatedAt: "2026-12-01T01:00:00.000Z" };
const NOW = new Date("2026-12-08T03:00:00Z");
const status = (): AutoStatus => ({ lastAutoSuccessAt: null, lastAutoAttemptAt: null, lastAutoError: null });

function setup(keys: PublicKeyInfo[] | undefined, over: Partial<AutoSettings> = {}) {
  const gate = createWriteGate({ drainMs: 5_000 });
  const w = { settings: { ...DEFAULT_AUTO, autoEnabled: true, autoTime: "01:00", ...over } as AutoSettings, status: status(), files: [] as string[], events: [] as string[], encoded: [] as PublicKeyInfo[][] };
  const deps: JobDeps = {
    now: () => NOW,
    exclusive: gate.exclusive,
    readState: async (): Promise<AutoState> => ({ settings: { ...w.settings }, status: { ...w.status }, zone: "UTC", ...(keys ? { keys } : {}) }),
    recordAttempt: async (at) => { w.events.push("attempt"); w.status.lastAutoAttemptAt = at; },
    buildPayload: async () => { w.events.push("build"); return { format: 1, tables: {} }; },
    encode: async (_p, ks) => { w.events.push(`encode:${ks.map((k) => k.keyId).join("+")}`); w.encoded.push(ks); return Buffer.from("file"); },
    write: async (name) => { w.events.push("write"); w.files.push(name); },
    recordSuccess: async (at) => { w.events.push("success"); w.status.lastAutoSuccessAt = at; },
    recordFailure: async (_at, err) => { w.events.push(`failure:${err}`); w.status.lastAutoError = err; },
    recordBusy: async () => {},
    list: async () => [...w.files],
    remove: async () => {},
    cleanPartials: async () => {},
    log: () => {},
  };
  return { w, deps };
}

describe("schedule files lock to the server's key (card #796 S2)", () => {
  it("locks with every key it is handed, server first; the schedule's own old key is never used", async () => {
    const own = { publicKey: "PK-OLD", keyId: "0000000000000000", keyCreatedAt: new Date("2026-01-01T00:00:00Z"), verifiedAt: new Date("2026-01-01T00:00:00Z") };
    const { w, deps } = setup([server, company], own);
    expect(await runAutoBackup(deps)).toBe("ok");
    expect(w.encoded).toEqual([[server, company]]);
    expect(w.files).toEqual(["YoSched auto 2026-12-08 0300 UTC.yosched-backup"]);
  });

  it("is due when switched on even with no key of its own", async () => {
    const { w, deps } = setup([server]);
    expect(w.settings.keyId).toBeNull();
    expect(await autoTick(deps, "s2-due")).toBe("ok");
    expect(w.encoded).toEqual([[server]]);
  });

  it("with no server key it builds nothing, writes nothing and records why (shown as it is, not as a failure)", async () => {
    const { w, deps } = setup([]);
    expect(await runAutoBackup(deps)).toBe("failed");
    expect(w.events).toEqual(["attempt", `failure:${WAITING_FOR_SERVER_KEY}`]);
    expect(w.files).toEqual([]);
    expect(autoHealth(NOW, w.settings, w.status)).toBe(WAITING_FOR_SERVER_KEY);
    // It tries again after the usual hour, so the reason clears once the server's key is made.
    expect(autoDue(new Date(NOW.getTime() + 30 * 60_000), w.settings, w.status, "UTC", { ownKey: false })).toBe(false);
    expect(autoDue(new Date(NOW.getTime() + 61 * 60_000), w.settings, w.status, "UTC", { ownKey: false })).toBe(true);
  });

  it("switched off is never due, keys or not", () => {
    expect(autoDue(NOW, { ...DEFAULT_AUTO, autoEnabled: false }, status(), "UTC", { ownKey: false })).toBe(false);
  });

  it("the server's own job (no keys handed) still needs and uses its own key", async () => {
    expect(autoDue(NOW, { ...DEFAULT_AUTO, autoEnabled: true, autoTime: "01:00" }, status(), "UTC")).toBe(false);
    const k = { publicKey: "PK-OWN", keyId: "1111111111111111", keyCreatedAt: new Date("2026-11-17T01:00:00Z"), verifiedAt: new Date("2026-11-17T01:00:00Z") };
    const { w, deps } = setup(undefined, k);
    expect(await runAutoBackup(deps)).toBe("ok");
    expect(w.encoded).toEqual([[{ publicKey: "PK-OWN", keyId: "1111111111111111", keyCreatedAt: "2026-11-17T01:00:00.000Z" }]]);
  });

  it("the 2-day note counts from when it was switched on when it never had a key of its own", () => {
    const on = { ...DEFAULT_AUTO, autoEnabled: true, autoChosenAt: new Date(NOW.getTime() - 60 * 60_000) };
    expect(autoHealth(NOW, on, status())).toBeNull();
    expect(autoHealth(new Date(NOW.getTime() + 3 * 86_400_000), on, status())).toMatch(/2 days/);
  });
});
