// Card #299: save the year export's two files as two downloads, kept as retry links until
// release(). The result always says exactly what was started: never a false "saved both".
// Card #311: no folder picker. Chrome refuses Desktop, Downloads and Documents as folders and
// warns about "edit files" on any other folder; its own "Ask where to save each file" setting
// gives the Mac save dialog for any folder, so downloads are the one way.

import { formatFiles, type ExportFormat } from "./export-scope";

export type ExportEnv = {
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  startDownload: (url: string, name: string) => void;
};

export type ExportBytes = { xlsx: Uint8Array; pdf: Uint8Array };

export type ExportOutcome = {
  kind: "saved" | "partial" | "downloads" | "cancelled" | "failed";
  message: string;
  saved: string[];
  failed: { name: string; error: string }[];
  retry: { name: string; url: string }[];
  /** Frees the retry links' object URLs. Safe to call more than once. */
  release: () => void;
};

const MIME = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
} as const;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)) || "unknown error";
const outcome = (o: Partial<ExportOutcome> & Pick<ExportOutcome, "kind" | "message">): ExportOutcome => ({
  saved: [], failed: [], retry: [], release: () => {}, ...o,
});

/** The browser's real environment. */
export function browserExportEnv(): ExportEnv {
  return {
    createObjectURL: (b) => URL.createObjectURL(b),
    revokeObjectURL: (u) => URL.revokeObjectURL(u),
    startDownload: (url, name) => {
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
  };
}

/** Build both files from one frozen snapshot (`baseName` is already validated), then
 *  download them. */
export async function runYearExport(
  baseName: string,
  generate: () => Promise<ExportBytes>,
  env: ExportEnv,
  isStale?: () => boolean,
): Promise<ExportOutcome> {
  const names = { xlsx: `${baseName}.xlsx`, pdf: `${baseName}.pdf` };
  let files: ExportBytes;
  try {
    files = await generate();
  } catch (e) {
    return outcome({ kind: "failed", message: `Export failed: ${errText(e)}. Nothing was saved.` });
  }
  return startDownloads(
    (["xlsx", "pdf"] as const).map((k) => ({ name: names[k], mime: MIME[k], bytes: files[k] })),
    env,
    isStale,
  );
}

/** Card #655: build the chosen format's files, then download only those. `isStale` (the
 *  dialog closed or a newer run started while the files were built) is checked before any
 *  download or object URL. */
export async function runExport(
  baseName: string,
  generate: () => Promise<{ xlsx?: Uint8Array; pdf?: Uint8Array }>,
  env: ExportEnv,
  format: ExportFormat,
  isStale?: () => boolean,
): Promise<ExportOutcome> {
  const kinds = formatFiles(format);
  let files: { xlsx?: Uint8Array; pdf?: Uint8Array };
  try {
    files = await generate();
  } catch (e) {
    return outcome({ kind: "failed", message: `Export failed: ${errText(e)}. Nothing was saved.` });
  }
  const missing = kinds.filter((k) => !files[k]);
  if (missing.length > 0) return outcome({ kind: "failed", message: `Export failed: the ${missing.join(" and ")} file was not made. Nothing was saved.` });
  const list = kinds.map((k) => ({ name: `${baseName}.${k}`, mime: MIME[k], bytes: files[k]! }));
  const r = startDownloads(list, env, isStale);
  if (r.kind !== "downloads") return r;
  const names = list.map((f) => f.name).join(" and ");
  return {
    ...r,
    message: list.length > 1
      ? `Downloads started: ${names}. If a file did not arrive, use its link below.`
      : `Download started: ${names}. If the file did not arrive, use its link below.`,
  };
}

/** Card #611: start downloads of files already built, kept as retry links until release().
 *  `isStale` is checked before anything starts: a reply that belongs to an older request never
 *  starts a download and never allocates an object URL. */
export function startDownloads(
  files: readonly { name: string; mime: string; bytes: Uint8Array }[],
  env: ExportEnv,
  isStale?: () => boolean,
): ExportOutcome {
  if (isStale?.()) return outcome({ kind: "cancelled", message: "Canceled: something changed while the file was being made." });
  const retry = files.map((f) => ({ name: f.name, url: env.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.mime })) }));
  for (const r of retry) env.startDownload(r.url, r.name);
  let released = false;
  return outcome({
    kind: "downloads",
    message: files.length > 1 ? "Downloads started. If a file did not arrive, use its link below." : "Download started. If the file did not arrive, use its link below.",
    retry,
    release: () => {
      if (released) return;
      released = true;
      for (const r of retry) env.revokeObjectURL(r.url);
    },
  });
}

/** Card #993 P5-2: a download's file name from its Content-Disposition (UTF-8 form first). */
export function downloadNameOf(cd: string | null, fallback: string): string {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd ?? "")?.[1];
  if (star) { try { return decodeURIComponent(star); } catch { /* a malformed name: the plain one */ } }
  return /filename="([^"]+)"/i.exec(cd ?? "")?.[1] ?? fallback;
}
