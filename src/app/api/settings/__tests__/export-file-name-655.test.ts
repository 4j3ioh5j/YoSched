import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

// Card #655: the month and range export file names are settings beside the year's, strict on
// write; a save that does not mention them (an old cached Settings page) keeps them.

const db = vi.hoisted(() => ({ prefs: null as Record<string, unknown> | null, writes: 0 }));

vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u" } }, userId: "u", permissions: ["settings:edit"], staffId: null }) }));
vi.mock("@/lib/prisma", () => {
  const shiftType = { findUnique: async () => null, findMany: async () => [] };
  const schedulingPreferences = {
    findFirst: async () => (db.prefs ? { ...db.prefs } : null),
    upsert: async (a: { update: Record<string, unknown>; create: Record<string, unknown> }) => {
      db.writes++;
      db.prefs = db.prefs ? { ...db.prefs, ...a.update } : { ...a.create };
      return { ...db.prefs };
    },
  };
  return { prisma: { shiftType, schedulingPreferences } };
});

import { PUT, GET } from "../scheduling-preferences/route";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const START = { id: "default", exportFileName: "Y_{YEAR}", exportFileNameMonth: "M_{YEAR}-{MONTH}", exportFileNameRange: "R_{FROM}_{TO}" };

beforeEach(() => {
  db.prefs = { ...START };
  db.writes = 0;
});

describe("month and range export file names (card #655)", () => {
  it.each([
    ["exportFileNameMonth", "Month {MONTH} of {YEAR}"],
    ["exportFileNameRange", "From {FROM} to {TO}"],
    ["exportFileNameRange", "Plain"],
  ])("saves %s = %j (trimmed)", async (key, v) => {
    expect((await PUT(req({ [key]: `  ${v} ` }))).status).toBe(200);
    expect(db.prefs![key]).toBe(v);
  });

  it.each(["exportFileNameMonth", "exportFileNameRange"])("%s: null clears it to the built-in default", async (key) => {
    expect((await PUT(req({ [key]: null }))).status).toBe(200);
    expect(db.prefs![key]).toBeNull();
  });

  it.each([
    ["exportFileNameMonth", ""],
    ["exportFileNameMonth", "a/{MONTH}"],
    ["exportFileNameMonth", 5],
    ["exportFileNameRange", "{FROM}:{TO}"],
    ["exportFileNameRange", "x."],
    ["exportFileNameRange", "x".repeat(101)],
    ["exportFileNameRange", true],
  ])("rejects %s = %j with 400 and writes nothing", async (key, bad) => {
    const res = await PUT(req({ [key]: bad }));
    expect(res.status).toBe(400);
    expect(db.writes).toBe(0);
    expect(db.prefs).toEqual(START);
  });

  it("a save without the new keys keeps them (old cached Settings page)", async () => {
    expect((await PUT(req({ exportFileName: "NEW_{YEAR}" }))).status).toBe(200);
    expect(db.prefs).toMatchObject({ exportFileName: "NEW_{YEAR}", exportFileNameMonth: "M_{YEAR}-{MONTH}", exportFileNameRange: "R_{FROM}_{TO}" });
  });

  it("GET returns them", async () => {
    const body = await (await GET()).json();
    expect(body).toMatchObject({ exportFileNameMonth: "M_{YEAR}-{MONTH}", exportFileNameRange: "R_{FROM}_{TO}" });
  });
});
