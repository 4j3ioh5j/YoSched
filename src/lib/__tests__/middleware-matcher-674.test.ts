import { describe, it, expect, vi } from "vitest";
import * as pageInfo from "next/dist/build/analysis/get-page-static-info";

// Next's own matcher compiler (the build uses it); its type declarations leave it out.
type Compile = (m: unknown, c: unknown) => { regexp: string }[];
const getMiddlewareMatchers = (pageInfo as unknown as { getMiddlewareMatchers: Compile }).getMiddlewareMatchers;

// Card #674 (second cause): the middleware's matcher, compiled the way Next compiles it under the
// /yosched basePath, never matched the home address itself (/yosched): its pattern needs a "/"
// after the basePath. So a signed-in visit to the home page skipped the middleware (no redirect to
// /go, no schedule header) and the page answered "not found". Every page address must run it.

vi.mock("next-auth", () => ({ default: () => ({ auth: (fn: unknown) => fn }) }));
const { config } = await import("@/middleware");

const matches = (path: string) =>
  getMiddlewareMatchers(config.matcher, { basePath: "/yosched", i18n: null })
    .some((m) => new RegExp(m.regexp).test(path));

describe("card #674: the middleware runs on every page address", () => {
  it("uses Next's real matcher compiler", () => {
    expect(typeof getMiddlewareMatchers).toBe("function");
  });

  it.each([
    "/yosched",
    "/yosched/",
    "/yosched/go",
    "/yosched/login",
    "/yosched/main/main",
    "/yosched/main/main/",
    "/yosched/main/main/settings",
    "/yosched/main/main/api/settings/time-zone",
    "/yosched/staff",
  ])("%s runs the middleware", (path) => {
    expect(matches(path)).toBe(true);
  });

  it.each(["/yosched/_next/static/chunks/app.js", "/yosched/_next/image", "/yosched/favicon.ico"])(
    "%s (a static file) skips it",
    (path) => {
      expect(matches(path)).toBe(false);
    },
  );
});
