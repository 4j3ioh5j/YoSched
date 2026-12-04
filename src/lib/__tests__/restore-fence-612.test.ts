import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { setScheduleLoaderForTests } from "@/lib/directory/schedules";
import { runInSchedule } from "@/lib/schedule-context";
import { gated, dirRoute, writeGate, withRestoreFence, gateFor, DIRECTORY_GATE, setGateLogForTests } from "@/lib/write-gate";

// Card #612 S3a, r4 layer 1 (T6): one restore at a time, server-wide, and nothing else while it
// runs. A restore holds the directory gate EXCLUSIVE, then every ready schedule's gate in id
// order; every schedule request and every directory request holds the directory gate SHARED
// (schedule requests before their own schedule's gate). Gate order everywhere: "@directory" →
// schedule gates by id ascending, so no holder of a schedule gate ever waits on "@directory".

const A = { id: "sa00000000000000000000000", companyId: "c1", companySlug: "main", slug: "a", name: "A", schemaName: "public", status: "ready" as const };
const B = { id: "sb00000000000000000000000", companyId: "c1", companySlug: "main", slug: "b", name: "B", schemaName: "s_b", status: "ready" as const };

const tick = () => new Promise((r) => setTimeout(r, 5));
const deferred = () => { let resolve!: () => void; const p = new Promise<void>((r) => { resolve = r; }); return { p, resolve }; };

let log: string[];
beforeEach(() => {
  setScheduleLoaderForTests(async () => [B, A]); // listed out of id order on purpose
  log = [];
  setGateLogForTests(log);
});
afterEach(() => {
  setGateLogForTests(null);
  setScheduleLoaderForTests(async () => [{ ...A, id: "smain0000000000000000000", slug: "main", companySlug: "main" }]);
});

describe("card #612 S3a: the restore fence", () => {
  it("takes the directory gate exclusive, then every ready schedule's gate by id", async () => {
    await withRestoreFence(async () => {
      expect(gateFor(DIRECTORY_GATE).holding()).toBe("exclusive");
      expect(gateFor(A.id).holding()).toBe("exclusive");
      expect(gateFor(B.id).holding()).toBe("exclusive");
    });
    expect(log).toEqual([`${DIRECTORY_GATE}:exclusive`, `${A.id}:exclusive`, `${B.id}:exclusive`]);
  });

  it("a schedule request takes the directory gate shared, then its own schedule's gate", async () => {
    const res = await runInSchedule(B, () => gated(async () => {
      expect(gateFor(DIRECTORY_GATE).holding()).toBe("shared");
      expect(gateFor(B.id).holding()).toBe("shared");
      return new Response("ok");
    })());
    expect(res.status).toBe(200);
    expect(log).toEqual([`${DIRECTORY_GATE}:shared`, `${B.id}:shared`]);
  });

  it("a schedule backup (exclusive on its schedule) takes the directory gate shared first", async () => {
    await runInSchedule(A, () => writeGate.exclusive(async () => {
      expect(gateFor(DIRECTORY_GATE).holding()).toBe("shared");
      expect(gateFor(A.id).holding()).toBe("exclusive");
    }));
    expect(log).toEqual([`${DIRECTORY_GATE}:shared`, `${A.id}:exclusive`]);
  });

  it("a directory request holds the directory gate shared and no schedule", async () => {
    const res = await dirRoute(async () => {
      expect(gateFor(DIRECTORY_GATE).holding()).toBe("shared");
      expect(gateFor(A.id).holding()).toBeNull();
      return new Response("ok");
    })();
    expect(res.status).toBe(200);
    expect(log).toEqual([`${DIRECTORY_GATE}:shared`]);
  });

  it("a restore in flight holds back a schedule request (of ANY schedule) and a directory request until it ends", async () => {
    const hold = deferred();
    const order: string[] = [];
    const restore = withRestoreFence(async () => { order.push("restore:start"); await hold.p; order.push("restore:end"); });
    await tick();
    const sched = runInSchedule(B, () => gated(async () => { order.push("schedule-write"); return new Response("ok"); })());
    const dir = dirRoute(async () => { order.push("dir-write"); return new Response("ok"); })();
    await tick(); await tick();
    expect(order).toEqual(["restore:start"]);
    hold.resolve();
    await Promise.all([restore, sched, dir]);
    expect(order.slice(0, 2)).toEqual(["restore:start", "restore:end"]);
    expect(order).toContain("schedule-write");
    expect(order).toContain("dir-write");
  });

  it("a restore waits for an in-flight directory request and an in-flight schedule request to finish", async () => {
    const holdDir = deferred();
    const holdSched = deferred();
    const order: string[] = [];
    const dir = dirRoute(async () => { order.push("dir:start"); await holdDir.p; order.push("dir:end"); return new Response("ok"); })();
    const sched = runInSchedule(A, () => gated(async () => { order.push("sched:start"); await holdSched.p; order.push("sched:end"); return new Response("ok"); })());
    await tick();
    const restore = withRestoreFence(async () => { order.push("restore"); });
    await tick(); await tick();
    expect(order).not.toContain("restore");
    holdDir.resolve();
    await tick(); await tick();
    expect(order).not.toContain("restore");
    holdSched.resolve();
    await Promise.all([dir, sched, restore]);
    expect(order[order.length - 1]).toBe("restore");
  });

  it("nested work inside the fence does not wait on itself", async () => {
    await withRestoreFence(async () => {
      await runInSchedule(A, () => writeGate.exclusive(async () => { expect(gateFor(A.id).holding()).toBe("exclusive"); }));
      const res = await dirRoute(async () => new Response("ok"))();
      expect(res.status).toBe(200);
    });
  });
});
