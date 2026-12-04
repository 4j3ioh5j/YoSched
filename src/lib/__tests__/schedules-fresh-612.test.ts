import { describe, it, expect, afterEach } from "vitest";
import { readySchedules, freshReadySchedules, setScheduleLoaderForTests, type ScheduleRow } from "@/lib/directory/schedules";

// Card #612 S3b: what a restore fences and what a directory write reaches is read NOW, never from the
// few-second cache and never from a load that began before the schedule became ready.

const row = (id: string, status: ScheduleRow["status"]): ScheduleRow =>
  ({ id, companyId: "c", companySlug: "co", slug: id, name: id, schemaName: id === "a" ? "public" : `s_${id}`, status });

afterEach(() => setScheduleLoaderForTests(null));

describe("card #612 S3b: fresh ready schedules", () => {
  it("sees a schedule made ready after the cache was filled", async () => {
    let rows = [row("a", "ready"), row("b", "provisioning")];
    setScheduleLoaderForTests(async () => rows);
    expect((await readySchedules()).map((s) => s.id)).toEqual(["a"]);
    rows = [row("a", "ready"), row("b", "ready")];
    expect((await readySchedules()).map((s) => s.id)).toEqual(["a"]); // the cache, as designed
    expect((await freshReadySchedules()).map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("never joins a load that began before it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    setScheduleLoaderForTests(async () => {
      calls++;
      if (calls === 1) { await gate; return [row("a", "ready"), row("b", "provisioning")]; }
      return [row("a", "ready"), row("b", "ready")];
    });
    const early = readySchedules();
    const fresh = freshReadySchedules();
    release();
    expect((await early).map((s) => s.id)).toEqual(["a"]);
    expect((await fresh).map((s) => s.id)).toEqual(["a", "b"]);
  });
});
