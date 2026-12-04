import { describe, it, expect } from "vitest";
import { submitScheduleForm, UNKNOWN } from "@/lib/schedule-admin-client";

// Card #612 S3b: the New schedule and Copy schedule forms' request and answer handling.

const reply = (status: number, body: unknown) => async () => ({ ok: status < 300, status, json: async () => body });

describe("card #612 S3b: schedule forms", () => {
  it("posts the new schedule and loads its address", async () => {
    const seen: [string, RequestInit][] = [];
    const r = await submitScheduleForm("/yosched", { kind: "new", body: { companyId: "co1", name: "B", slug: "b" } },
      async (u, i) => { seen.push([u, i]); return { ok: true, status: 201, json: async () => ({ id: "c1", address: "acme/b" }) }; });
    expect(r).toEqual({ ok: true, href: "/yosched/acme/b/" });
    expect(seen[0][0]).toBe("/yosched/api/dir/schedules");
    expect(JSON.parse(String(seen[0][1].body))).toEqual({ companyId: "co1", name: "B", slug: "b" });
  });
  it("posts a copy to the copy route", async () => {
    const seen: string[] = [];
    await submitScheduleForm("/yosched", { kind: "copy", body: { sourceScheduleId: "s1", name: "C", slug: "c", withAccess: false } },
      async (u) => { seen.push(u); return { ok: true, status: 201, json: async () => ({ address: "acme/c" }) }; });
    expect(seen).toEqual(["/yosched/api/dir/schedules/copy"]);
  });
  it("shows the server's message, a session end, a network failure, and never follows a strange address", async () => {
    expect(await submitScheduleForm("", { kind: "new", body: { companyId: "c", name: "n", slug: "s" } }, reply(409, { error: "Taken." }))).toEqual({ ok: false, error: "Taken." });
    expect((await submitScheduleForm("", { kind: "new", body: { companyId: "c", name: "n", slug: "s" } }, reply(401, {}))).ok).toBe(false);
    expect(await submitScheduleForm("", { kind: "new", body: { companyId: "c", name: "n", slug: "s" } }, async () => { throw new Error("down"); }))
      .toEqual({ ok: false, error: UNKNOWN });
    expect((await submitScheduleForm("", { kind: "new", body: { companyId: "c", name: "n", slug: "s" } }, reply(201, { address: "//evil.example/x" }))).ok).toBe(false);
  });
  it("card #612 S3b r1: a lost or unreadable answer never says nothing was made", async () => {
    const f = { kind: "new" as const, body: { companyId: "c", name: "n", slug: "s" } };
    expect(UNKNOWN).not.toMatch(/nothing was made/i);
    expect(await submitScheduleForm("", f, async () => { throw new TypeError("Failed to fetch"); })).toEqual({ ok: false, error: UNKNOWN });
    expect(await submitScheduleForm("", f, async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("html"); } }))).toEqual({ ok: false, error: UNKNOWN });
    expect(await submitScheduleForm("", f, reply(201, null))).toMatchObject({ ok: false, error: expect.stringMatching(/was made/) });
    expect(await submitScheduleForm("", f, reply(400, {}))).toEqual({ ok: false, error: "The schedule wasn't made (error 400)." });
  });
});
