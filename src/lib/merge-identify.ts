/**
 * Card #993 P2: which file YoSched already knows an upload to be, read from the database now (the
 * rules are in merge-file-name.ts). Read only.
 */
import { createHash } from "node:crypto";
import { prisma } from "./prisma";
import { autoFileName, recognizeFile, withoutCopyMark, type FileIdentity } from "./merge-file-name";
import type { StampRead } from "./xlsx-stamp";

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Card #1030 S3: `stamp` is the workbook's YoSched stamp (merge-file-read.ts). A stamp naming a kept
 *  export is the file that export was made for, whatever the upload is called now. Read only: the
 *  export is marked as saved by the review, never here. */
export async function identifyUpload(uploadName: string, bytes: Uint8Array, pattern: string, stamp: StampRead = null): Promise<FileIdentity> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const autoName = autoFileName(uploadName, pattern);
  const names = [...new Set([uploadName, withoutCopyMark(uploadName)])];
  const stampId = stamp !== null && stamp !== "unreadable" ? stamp.exportId : null;
  const [stamped, exports, run, imp, files] = await Promise.all([
    stampId === null ? null : prisma.mergeExport.findUnique({ where: { id: stampId }, select: { fileId: true, fileName: true, exportedAt: true, rangeStart: true, rangeEnd: true, file: { select: { name: true } } } }),
    prisma.mergeExport.findMany({ where: { fileName: { in: names } }, select: { fileId: true, fileName: true, exportedAt: true, rangeStart: true, rangeEnd: true, file: { select: { name: true } } } }),
    prisma.mergeRun.findFirst({ where: { fileHash: hash, fileId: { not: null } }, orderBy: { createdAt: "desc" }, select: { fileId: true, createdAt: true, file: { select: { name: true } } } }),
    prisma.mergeImport.findFirst({ where: { fileHash: hash }, orderBy: { createdAt: "desc" }, select: { fileId: true, createdAt: true, file: { select: { name: true } } } }),
    prisma.mergeFile.findMany({ where: { name: { equals: autoName, mode: "insensitive" } }, select: { id: true, name: true } }),
  ]);
  const hashed = [
    ...(run?.fileId && run.file ? [{ fileId: run.fileId, fileLabel: run.file.name, at: run.createdAt }] : []),
    ...(imp ? [{ fileId: imp.fileId, fileLabel: imp.file.name, at: imp.createdAt }] : []),
  ];
  return recognizeFile({
    uploadName,
    autoName,
    stamped: stamped ? { fileId: stamped.fileId, fileName: stamped.fileName, exportedAt: stamped.exportedAt, fileLabel: stamped.file.name, range: { start: day(stamped.rangeStart), end: day(stamped.rangeEnd) } } : null,
    exports: exports.map((e) => ({ fileId: e.fileId, fileName: e.fileName, exportedAt: e.exportedAt, fileLabel: e.file.name, range: { start: day(e.rangeStart), end: day(e.rangeEnd) } })),
    hashed,
    files,
  });
}
