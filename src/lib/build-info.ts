// Card #230: what Settings › About YoSched shows, read ONCE at build time by
// next.config.ts and inlined as env values. No app imports: next.config loads this.
//
//   version, maker → package.json ("version", "author")
//   build, release → the git commit being built (its short sha and commit date)
//   built at       → the moment of the build (card #856): the update script builds right before
//                    the restart, so this is when the version went live on this server
//
// Every read may fail (no git in the build dir, unreadable package.json). A failure
// gives an empty value — the build must not break over an About box, and the page
// shows the value as unknown rather than inventing one.

export type BuildEnv = {
  YOSCHED_VERSION: string;
  YOSCHED_COMMIT: string;
  YOSCHED_COMMITTED_AT: string;
  /** Card #856: when this build was made (ISO, UTC). */
  YOSCHED_BUILT_AT: string;
  YOSCHED_MAKER_NAME: string;
  YOSCHED_MAKER_URL: string;
  /** Card #753 slice G: the maker's contact, for the public landing page (package.json author.email). */
  YOSCHED_MAKER_EMAIL: string;
};

type Pkg = { version?: unknown; author?: unknown };

function attempt<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

// npm's author field: { name, email, url } or "Name <email> (url)". An email that is not one is left out.
function emailOf(v: string): string {
  return /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/.test(v) ? v : "";
}

function parseAuthor(author: unknown): { name: string; url: string; email: string } {
  if (author && typeof author === "object") {
    const a = author as { name?: unknown; url?: unknown; email?: unknown };
    return { name: str(a.name), url: str(a.url), email: emailOf(str(a.email)) };
  }
  const s = str(author);
  if (!s) return { name: "", url: "", email: "" };
  const url = /\(([^)]*)\)/.exec(s)?.[1]?.trim() ?? "";
  const email = emailOf(/<([^>]*)>/.exec(s)?.[1]?.trim() ?? "");
  const name = s.replace(/<[^>]*>/, "").replace(/\([^)]*\)/, "").trim();
  return { name, url, email };
}

export function readBuildInfo(readPkg: () => Pkg, git: (args: string) => string, now: () => Date = () => new Date()): BuildEnv {
  const pkg = attempt(readPkg) ?? {};
  const author = parseAuthor(pkg.author);
  return {
    YOSCHED_VERSION: str(pkg.version),
    YOSCHED_COMMIT: str(attempt(() => git("rev-parse --short HEAD"))),
    YOSCHED_COMMITTED_AT: str(attempt(() => git("log -1 --format=%cI HEAD"))),
    YOSCHED_BUILT_AT: str(attempt(() => now().toISOString())),
    YOSCHED_MAKER_NAME: author.name,
    YOSCHED_MAKER_URL: author.url,
    YOSCHED_MAKER_EMAIL: author.email,
  };
}
