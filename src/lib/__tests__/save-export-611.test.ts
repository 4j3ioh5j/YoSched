import { describe, it, expect } from "vitest";
import { startDownloads, type ExportEnv } from "../save-export";

// Card #611 slice 6b-1: one-file downloads for the merged file. A stale reply starts nothing and
// allocates nothing; release frees every link once.

function env() {
  const log: string[] = [];
  let n = 0;
  const e: ExportEnv = {
    createObjectURL: () => { const u = `blob:${++n}`; log.push(`create ${u}`); return u; },
    revokeObjectURL: (u) => log.push(`revoke ${u}`),
    startDownload: (u, name) => log.push(`start ${u} ${name}`),
  };
  return { e, log };
}
const file = { name: "MD merged 2026-11-30.xlsx", mime: "application/x", bytes: new Uint8Array([1]) };

describe("startDownloads", () => {
  it("starts the one file and keeps a retry link until release, freed once", () => {
    const { e, log } = env();
    const o = startDownloads([file], e);
    expect(o.kind).toBe("downloads");
    expect(o.retry).toEqual([{ name: file.name, url: "blob:1" }]);
    o.release(); o.release();
    expect(log).toEqual(["create blob:1", `start blob:1 ${file.name}`, "revoke blob:1"]);
  });
  it("a stale reply starts nothing and allocates nothing", () => {
    const { e, log } = env();
    const o = startDownloads([file], e, () => true);
    expect(o.kind).toBe("cancelled");
    expect(log).toEqual([]);
  });
});
