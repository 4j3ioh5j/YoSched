/**
 * Card #611 slice 6b-1: write a CSV in an uploaded file's own format (src/lib/merge-file-read.ts
 * CsvFormat): its delimiter, line ending, BOM, trailing newline and encoding. Quoting is minimal
 * (only a cell holding the delimiter, a quote, a line break, or leading or trailing spaces).
 * UTF-16 and windows-1252 are encoded here (TextEncoder writes UTF-8 only); a character the
 * encoding cannot hold refuses the file with its name, never a silent "?".
 */
import type { CsvFormat } from "./merge-file-read";

export function csvCell(v: string, delimiter: string): string {
  const needs = v.includes(delimiter) || v.includes('"') || v.includes("\n") || v.includes("\r") || v !== v.trim();
  return needs ? `"${v.replaceAll('"', '""')}"` : v;
}

// windows-1252's 0x80–0x9F block (the rest of 0x00–0xFF is Latin-1).
const CP1252_HIGH: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89,
  0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

function encode(text: string, f: CsvFormat): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  if (f.encoding === "utf-8") {
    const body = new TextEncoder().encode(text);
    if (!f.bom) return { ok: true, bytes: body };
    const out = new Uint8Array(body.length + 3);
    out.set([0xef, 0xbb, 0xbf]);
    out.set(body, 3);
    return { ok: true, bytes: out };
  }
  if (f.encoding === "windows-1252") {
    const out: number[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      const b = cp < 0x80 || (cp >= 0xa0 && cp <= 0xff) ? cp : CP1252_HIGH[cp];
      if (b === undefined) return { ok: false, error: `"${ch}" can't be written in the file's encoding (Windows-1252). Change the name that holds it, or save the file as UTF-8.` };
      out.push(b);
    }
    return { ok: true, bytes: Uint8Array.from(out) };
  }
  const le = f.encoding === "utf-16le";
  const units = text.length + (f.bom ? 1 : 0);
  const out = new Uint8Array(units * 2);
  let at = 0;
  const put = (u: number) => { out[at++] = le ? u & 0xff : u >> 8; out[at++] = le ? u >> 8 : u & 0xff; };
  if (f.bom) put(0xfeff);
  for (let i = 0; i < text.length; i++) put(text.charCodeAt(i));
  return { ok: true, bytes: out };
}

export function encodeCsv(rows: readonly (readonly string[])[], f: CsvFormat): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  let text = rows.map((r) => r.map((c) => csvCell(c, f.delimiter)).join(f.delimiter)).join(f.lineEnding);
  if (f.trailingNewline && rows.length) text += f.lineEnding;
  return encode(text, f);
}
