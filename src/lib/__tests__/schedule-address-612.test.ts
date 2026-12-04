import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

// Card #612 S3a: a request names its schedule in its address. The middleware turns
// /yosched/<company>/<schedule>/… into the x-yosched-schedule header; the resolver reads it.
// S1's fallback ("the only ready schedule") is gone: no context and no header → refused.

const h = vi.hoisted(() => ({ header: null as string | null, outside: false }));
vi.mock("next/headers", () => ({
  headers: async () => {
    if (h.outside) throw new Error("`headers` was called outside a request scope. Read more: https://nextjs.org/docs/messages/next-dynamic-api-wrong-context");
    return new Headers(h.header ? { "x-yosched-schedule": h.header } : {});
  },
}));

import { setScheduleLoaderForTests } from "@/lib/directory/schedules";
import { resolveSchedule, runInSchedule, NoScheduleError, ScheduleUnavailableError, setDefaultScheduleForTests } from "@/lib/schedule-context";

const MAIN = { id: "smain0000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" as const };
const NIGHT = { id: "snight000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "nights", name: "Nights", schemaName: "s_snight000000000000000000", status: "ready" as const };
const OTHER = { id: "sother000000000000000000", companyId: "cother000000000000000000", companySlug: "acme", slug: "main", name: "Acme", schemaName: "s_sother000000000000000000", status: "ready" as const };
const NEW = { id: "snew00000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "new", name: "New", schemaName: "s_snew00000000000000000000", status: "provisioning" as const };

beforeEach(() => {
  h.header = null; h.outside = false;
  setScheduleLoaderForTests(async () => [MAIN, NIGHT, OTHER, NEW]);
  setDefaultScheduleForTests(null);
});
afterAll(() => {
  setScheduleLoaderForTests(async () => [MAIN]);
  setDefaultScheduleForTests({ id: MAIN.id, schemaName: MAIN.schemaName });
});

describe("card #612 S3a: the schedule comes from the request's address", () => {
  it("the header names company and schedule slugs", async () => {
    h.header = "main/nights";
    expect(await resolveSchedule()).toEqual({ id: NIGHT.id, schemaName: NIGHT.schemaName });
    h.header = "acme/main";
    expect(await resolveSchedule()).toEqual({ id: OTHER.id, schemaName: OTHER.schemaName });
  });

  it("an unknown company or schedule is not found (404), never a guess", async () => {
    for (const v of ["main/nope", "nope/main", "main", "main/nights/extra", "", "/", "MAIN/main"]) {
      h.header = v || null;
      await expect(resolveSchedule(), v).rejects.toBeInstanceOf(NoScheduleError);
    }
  });

  it("a schedule that is not ready yet answers 503", async () => {
    h.header = "main/new";
    await expect(resolveSchedule()).rejects.toBeInstanceOf(ScheduleUnavailableError);
  });

  it("no context and no header: refused, even with ONE ready schedule (S1's fallback is gone)", async () => {
    setScheduleLoaderForTests(async () => [MAIN]);
    await expect(resolveSchedule()).rejects.toBeInstanceOf(NoScheduleError);
    h.outside = true; // a job outside any request
    await expect(resolveSchedule()).rejects.toBeInstanceOf(NoScheduleError);
  });

  it("the schedule the work already runs in wins over a header", async () => {
    h.header = "acme/main";
    const got = await runInSchedule(NIGHT, () => resolveSchedule());
    expect(got.id).toBe(NIGHT.id);
  });

  it("an unexpected error from headers() is not swallowed", async () => {
    vi.resetModules();
    vi.doMock("next/headers", () => ({ headers: async () => { throw new Error("Route / couldn't be rendered statically"); } }));
    const ctx = await import("@/lib/schedule-context");
    ctx.setDefaultScheduleForTests(null);
    await expect(ctx.resolveSchedule()).rejects.toThrow(/rendered statically/);
    vi.doUnmock("next/headers");
  });

  it("the test-only default is ignored outside the test runner", async () => {
    const was = process.env.VITEST;
    try {
      delete process.env.VITEST;
      setDefaultScheduleForTests({ id: MAIN.id, schemaName: MAIN.schemaName });
      await expect(resolveSchedule()).rejects.toBeInstanceOf(NoScheduleError);
    } finally {
      process.env.VITEST = was;
      setDefaultScheduleForTests(null);
    }
  });
});
