/**
 * Card #993 P2: which file YoSched already knows an upload to be, read from the database now (the
 * rules are in merge-file-name.ts). Read only.
 */
import { createHash } from "node:crypto";
import { prisma } from "./prisma";
import { autoFileName, recognizeFile, withoutCopyMark, type FileIdentity } from "./merge-file-name";

export async function identifyUpload(uploadName: string, bytes: Uint8Array, pattern: string): Promise<FileIdentity> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const autoName = autoFileName(uploadName, pattern);
  const names = [...new Set([uploadName, withoutCopyMark(uploadName)])];
  const [exports, run, imp, files] = await Promise.all([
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
    exports: exports.map((e) => ({ fileId: e.fileId, fileName: e.fileName, exportedAt: e.exportedAt, fileLabel: e.file.name, range: { start: e.rangeStart.toISOString().slice(0, 10), end: e.rangeEnd.toISOString().slice(0, 10) } })),
    hashed,
    files,
  });
}
