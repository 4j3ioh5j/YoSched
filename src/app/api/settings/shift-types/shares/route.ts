// Card #1327: GET ?id=<shiftTypeId> → each person's part of a shift under every way to distribute it. Only their FTE counts
// here, not leave, requests or their own rules. It shows people's FTE, so it needs both permissions.
import { getSession } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { allocatedPart, distributionShares } from "@/lib/allocation";
import { effectiveFte } from "@/lib/fte";
import { shareGroupIds } from "@/lib/shift-share-link";
import { gated } from "@/lib/write-gate";
import { NextRequest, NextResponse } from "next/server";

async function handleGET(req: NextRequest) {
  const { error, permissions } = await getSession("settings:view");
  if (error) return error;
  if (!permissions.includes("staff:view")) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });
  const [shifts, staff] = await Promise.all([
    prisma.shiftType.findMany(),
    prisma.staff.findMany({
      where: { isActive: true, isAutoScheduled: true, eligibleShifts: { some: { shiftTypeId: id } } },
      include: { employmentType: true, allocations: true }, orderBy: [{ sortOrder: "asc" }, { initials: "asc" }],
    }),
  ]);
  if (!shifts.some((s) => s.id === id)) return NextResponse.json({ error: "Shift type not found" }, { status: 404 });
  // As if this load were distributed by unallocated FTE: a part allocated to the load itself would then not count.
  const load = new Set([id, ...shareGroupIds(id, shifts)]);
  const asUnallocated = shifts.map((s) => (load.has(s.id) ? { ...s, shareLimit: true, distributeBy: "unallocated" } : s));
  return NextResponse.json({
    people: distributionShares(staff.map((p) => {
      const fte = effectiveFte(p, p.employmentType);
      return { id: p.id, initials: p.initials, fte: fte ?? 0, allocated: allocatedPart(p.allocations, fte, asUnallocated) };
    })),
  });
}

export const GET = gated(handleGET);
