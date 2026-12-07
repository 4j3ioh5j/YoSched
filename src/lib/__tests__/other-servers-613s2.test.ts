import { describe, it, expect } from "vitest";
import { parseOtherServerInput, otherServerOpenHref, OtherServerError, MAX_OTHER_SERVERS } from "@/lib/directory/other-servers";
import { validateOtherServersPart } from "@/lib/backup/other-servers-part";
import { BackupFileError } from "@/lib/backup/format";

// Card #613 slice 2: the list of other servers. An address follows the rule of the server's own public
// address (an http or https origin only) and is stored as its origin; this server's own address is refused.

const OWN = "https://devbox-1.example";
const parse = (name: unknown, address: unknown, own: string | null = OWN) => parseOtherServerInput({ name, address }, own);
const status = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof OtherServerError ? e.status : -1; } return 0; };

describe("an other server's name and address (card #613 slice 2)", () => {
  it("takes an origin and stores it normalized", () => {
    expect(parse(" East ", "HTTPS://East.Example.com/")).toEqual({ name: "East", address: "https://east.example.com" });
    expect(parse("East", "https://east.example.com")).toEqual({ name: "East", address: "https://east.example.com" });
    expect(parse("Lab", "http://192.0.2.10:3000")).toEqual({ name: "Lab", address: "http://192.0.2.10:3000" });
  });

  it("refuses anything but an http or https origin", () => {
    for (const bad of ["", "   ", "east.example.com", "https://east.example.com/yosched", "https://east.example.com/admin/",
      "https://east.example.com/?a=1", "https://east.example.com/#x", "https://user:pw@east.example.com", "ftp://east.example.com",
      "javascript:alert(1)", 5, null, undefined]) {
      expect(status(() => parse("East", bad)), String(bad)).toBe(400);
    }
    try { parse("East", "https://east.example.com/yosched"); } catch (e) {
      expect((e as Error).message).toBe("Give the server's web address: http or https and its host name only, with no path (not /yosched).");
    }
  });

  it("refuses a name that is empty, too long or not text", () => {
    expect(status(() => parse("", "https://east.example.com"))).toBe(400);
    expect(status(() => parse("   ", "https://east.example.com"))).toBe(400);
    expect(status(() => parse("x".repeat(101), "https://east.example.com"))).toBe(400);
    expect(status(() => parse(7, "https://east.example.com"))).toBe(400);
    expect(parse("x".repeat(100), "https://east.example.com").name).toHaveLength(100);
  });

  it("refuses this server's own address, in any spelling, and takes any address when this server has none", () => {
    for (const own of ["https://devbox-1.example", "HTTPS://DEVBOX-1.example/"]) {
      expect(status(() => parse("Me", own))).toBe(400);
      try { parse("Me", own); } catch (e) { expect((e as Error).message).toBe("That is this server's address."); }
    }
    expect(parse("Me", OWN, null).address).toBe(OWN);
  });

  it("opens the other server's own Admin page", () => {
    expect(otherServerOpenHref("https://east.example.com")).toBe("https://east.example.com/yosched/admin");
  });
});

const entry = (i: number, over: Record<string, unknown> = {}) => ({ id: `os${i}`, name: `Server ${i}`, address: `https://s${i}.example.com`, createdAt: "2026-12-07T10:00:00.000Z", ...over });
const ok = (f: unknown) => () => validateOtherServersPart(f as never);

describe("the other servers in the server's backup (directory format 10)", () => {
  it("takes a good list and an empty one", () => {
    expect(ok({ format: 10, otherServers: [entry(1), entry(2)] })).not.toThrow();
    expect(ok({ format: 10, otherServers: [] })).not.toThrow();
    expect(ok({ format: 10, otherServers: Array.from({ length: MAX_OTHER_SERVERS }, (_, i) => entry(i)) })).not.toThrow();
  });

  it("format 10 must carry it; older formats must not", () => {
    expect(ok({ format: 10 })).toThrow(BackupFileError);
    expect(ok({ format: 9, otherServers: [] })).toThrow(BackupFileError);
    expect(ok({ format: 9 })).not.toThrow();
  });

  it("refuses a damaged list", () => {
    expect(ok({ format: 10, otherServers: {} })).toThrow(BackupFileError);
    expect(ok({ format: 10, otherServers: Array.from({ length: MAX_OTHER_SERVERS + 1 }, (_, i) => entry(i)) })).toThrow(BackupFileError);
    for (const bad of [
      entry(1, { extra: 1 }),
      (({ createdAt: _c, ...e }) => e)(entry(1)),
      entry(1, { id: "" }), entry(1, { id: "x".repeat(65) }), entry(1, { id: 3 }),
      entry(1, { name: "" }), entry(1, { name: " padded " }), entry(1, { name: "x".repeat(101) }),
      entry(1, { address: "https://s1.example.com/yosched" }), entry(1, { address: "HTTPS://S1.example.com" }), entry(1, { address: "https://s1.example.com/" }),
      entry(1, { createdAt: "never" }),
      null, [],
    ]) expect(ok({ format: 10, otherServers: [bad] }), JSON.stringify(bad)).toThrow(BackupFileError);
    expect(ok({ format: 10, otherServers: [entry(1), entry(1, { address: "https://other.example.com" })] })).toThrow(BackupFileError); // one id twice
    expect(ok({ format: 10, otherServers: [entry(1), entry(2, { address: entry(1).address })] })).toThrow(BackupFileError); // one address twice
  });
});
