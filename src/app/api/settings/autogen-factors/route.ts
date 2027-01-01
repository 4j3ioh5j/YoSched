import { getSession } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { validateFactorOrder } from "@/lib/autogen-factor-order";
import { validateHoursPolicies, HOURS_POLICY_KEYS } from "@/lib/autogen-hours-policy";
import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";

// Auto-generation objective priority (#252, Slice 1). The negotiable factors are a
// fixed catalog seeded by migration; Slice 1 only lets an admin REORDER them (no
// add/remove/disable yet). GET returns them in precedence order; PUT accepts the new
// order and rewrites sortOrder; it may also carry `policies` ({ overHours?, underHours? } →
// prohibited | discouraged | allowed), the pay-period hours policy on those two rows.
// An order-only body leaves the policies untouched.

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  const factors = await prisma.autoGenFactor.findMany({ orderBy: { sortOrder: "asc" } });
  return NextResponse.json(factors);
}

async function handlePUT(req: NextRequest) {
  // Admin-level carveout (#252 follow-up): changing the priority order needs its own
  // permission, not the general settings:edit — a stray reorder shifts dept-wide scheduling.
  const { error } = await getSession("settings:autogen-priority");
  if (error) return error;

  const body = (await req.json().catch(() => null)) as { order?: unknown; policies?: unknown } | null;

  const existing = await prisma.autoGenFactor.findMany({ orderBy: { sortOrder: "asc" } });
  const existingKeys = existing.map((f) => f.key);

  const result = validateFactorOrder(body?.order, existingKeys);
  if (!result.ok) {
    return NextResponse.json({ error: result.error, expected: existingKeys }, { status: 400 });
  }

  const policies = validateHoursPolicies(body?.policies);
  if (!policies.ok) {
    return NextResponse.json({ error: policies.error }, { status: 400 });
  }
  for (const k of Object.keys(policies.policies)) {
    if (!existingKeys.includes(k)) {
      return NextResponse.json({ error: `policies: factor "${k}" does not exist` }, { status: 400 });
    }
  }

  const byKey = new Map(existing.map((f) => [f.key, f]));
  await prisma.$transaction(async (tx) => {
    for (const [i, key] of result.order.entries()) {
      const policy = (HOURS_POLICY_KEYS as readonly string[]).includes(key)
        ? policies.policies[key as (typeof HOURS_POLICY_KEYS)[number]]
        : undefined;
      await tx.autoGenFactor.update({
        where: { id: byKey.get(key)!.id },
        data: policy !== undefined ? { sortOrder: i, hoursPolicy: policy } : { sortOrder: i },
      });
    }
  });

  const updated = await prisma.autoGenFactor.findMany({ orderBy: { sortOrder: "asc" } });
  return NextResponse.json(updated);
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
