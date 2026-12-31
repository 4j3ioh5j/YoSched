/**
 * GraphSpec — the single serializable source of truth for the statistics
 * graphing tool. Every picker control reads/writes this object, and the chart
 * is a pure function of it. Saving a view (a later slice) is just persisting a
 * GraphSpec. See docs/statistics-revamp-plan.md.
 *
 * Slice 1 introduces the type and the pure series/filter helpers it will drive.
 * The page still computes server-side for now; client-side recompute and the
 * remaining controls land in subsequent slices.
 */

export type GraphMetric =
  | "shiftCount"
  | "hours"
  | "holidays"
  | "desirability"
  | "equityDeviation"
  /** a specific tracked shift code, e.g. "shift:CALL" */
  | `shift:${string}`;

/** What counts are divided by. Card #1327: "unallocated" = the FTE left after a person's allocated time. */
export type GraphNormalize = "raw" | "fte" | "unallocated";

export const PER_UNIT: Record<GraphNormalize, string> = { raw: "", fte: "per 1.0 FTE", unallocated: "per 1.0 unallocated FTE" };

export type GraphChart = "bar" | "pie" | "radar" | "heatmap";

export type GraphDateRange =
  | { kind: "payPeriods"; payPeriodIds: string[] }
  | { kind: "years"; years: number[] }
  | { kind: "custom"; start: string; end: string };

export type GraphStaffFilter = {
  all?: boolean;
  /** explicit staff ids */
  names?: string[];
  /** Card #71: employment type by id (never by its renamable name); null/absent = any type. */
  employmentTypeId?: string | null;
  minFtePct?: number | null;
};

export type GraphSpec = {
  version: 1;
  dateRange: GraphDateRange;
  staff: GraphStaffFilter;
  metric: GraphMetric;
  /** stack bar/area series by shift code */
  groupByShiftCode?: boolean;
  chart: GraphChart;
  normalize: GraphNormalize;
  weighting: "none" | "opportunity";
};

/**
 * Default spec — reproduces today's Statistics view: a raw, per-staff shift
 * distribution bar chart across all staff and the full date range.
 */
export const DEFAULT_SPEC: GraphSpec = {
  version: 1,
  dateRange: { kind: "custom", start: "", end: "" },
  staff: { all: true },
  metric: "shiftCount",
  groupByShiftCode: true,
  chart: "bar",
  normalize: "raw",
  weighting: "none",
};

/* ------------------------------------------------------------------ *
 * URL encoding (?g=...) — shareable links with zero DB cost.
 *
 * encodeSpec/decodeSpec round-trip a GraphSpec through a URL query value.
 * decodeSpec is defensive: the input is untrusted (anyone can edit the URL),
 * so it coerces field-by-field onto DEFAULT_SPEC and drops anything invalid,
 * returning null only when the value isn't parseable JSON or isn't an object.
 * ------------------------------------------------------------------ */

const METRICS: GraphMetric[] = ["shiftCount", "hours", "holidays", "desirability", "equityDeviation"];
const CHARTS: GraphChart[] = ["bar", "pie", "radar", "heatmap"];

function isMetric(v: unknown): v is GraphMetric {
  return typeof v === "string" && (METRICS.includes(v as GraphMetric) || v.startsWith("shift:"));
}

export function encodeSpec(spec: GraphSpec): string {
  return encodeURIComponent(JSON.stringify(spec));
}

function coerceDateRange(v: unknown): GraphDateRange {
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.kind === "payPeriods" && Array.isArray(o.payPeriodIds)) {
      return { kind: "payPeriods", payPeriodIds: o.payPeriodIds.filter((x): x is string => typeof x === "string") };
    }
    if (o.kind === "years" && Array.isArray(o.years)) {
      return {
        kind: "years",
        years: o.years.filter((x): x is number => typeof x === "number" && Number.isInteger(x)),
      };
    }
    if (o.kind === "custom" && typeof o.start === "string" && typeof o.end === "string") {
      return { kind: "custom", start: o.start, end: o.end };
    }
  }
  return { ...DEFAULT_SPEC.dateRange };
}

function coerceStaff(v: unknown): GraphStaffFilter {
  if (!v || typeof v !== "object") return { ...DEFAULT_SPEC.staff };
  const o = v as Record<string, unknown>;
  const staff: GraphStaffFilter = {};
  if (typeof o.all === "boolean") staff.all = o.all;
  if (Array.isArray(o.names)) staff.names = o.names.filter((x): x is string => typeof x === "string");
  if (typeof o.employmentTypeId === "string") staff.employmentTypeId = o.employmentTypeId;
  else if (o.employmentTypeId === null) staff.employmentTypeId = null;
  // The legacy name key (`employmentType`) is dropped, never resolved by name: a renamed or reused
  // name would pick the wrong type. Writers refuse it (hasLegacyEmploymentTypeName).

  if (typeof o.minFtePct === "number" && Number.isFinite(o.minFtePct)) staff.minFtePct = o.minFtePct;
  else if (o.minFtePct === null) staff.minFtePct = null;
  return Object.keys(staff).length ? staff : { ...DEFAULT_SPEC.staff };
}

/**
 * Coerce an already-parsed value into a valid GraphSpec. Never throws and always
 * returns a complete spec: every field is validated against DEFAULT_SPEC and bad
 * values are dropped. Non-object input yields a fresh DEFAULT_SPEC. This is the
 * single trust boundary for untrusted specs — shared by the URL decoder
 * (decodeSpec) and the saved-views API (which persists user-supplied blobs).
 */
export function coerceSpec(parsed: unknown): GraphSpec {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_SPEC };
  }
  const o = parsed as Record<string, unknown>;

  const spec: GraphSpec = {
    version: 1,
    dateRange: coerceDateRange(o.dateRange),
    staff: coerceStaff(o.staff),
    metric: isMetric(o.metric) ? o.metric : DEFAULT_SPEC.metric,
    chart: CHARTS.includes(o.chart as GraphChart) ? (o.chart as GraphChart) : DEFAULT_SPEC.chart,
    normalize: o.normalize === "fte" || o.normalize === "unallocated" ? o.normalize : "raw",
    weighting: o.weighting === "opportunity" ? "opportunity" : "none",
  };
  spec.groupByShiftCode =
    typeof o.groupByShiftCode === "boolean" ? o.groupByShiftCode : DEFAULT_SPEC.groupByShiftCode;
  return spec;
}

export function decodeSpec(raw: string): GraphSpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return coerceSpec(parsed);
}

/**
 * Card #71: true when a submitted spec still carries the pre-#71 employment-type NAME filter
 * (a browser running the old bundle). Saved-view writers refuse it with 409 so the user reloads,
 * instead of silently saving "any type".
 */
export function hasLegacyEmploymentTypeName(spec: unknown): boolean {
  if (!spec || typeof spec !== "object") return false;
  const staff = (spec as Record<string, unknown>).staff;
  if (!staff || typeof staff !== "object") return false;
  const v = (staff as Record<string, unknown>).employmentType;
  return typeof v === "string" && v !== "";
}
