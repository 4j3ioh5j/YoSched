import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { connectorMacro } from "../connector-macro";

// Card #1041 (PLAN #7529, APPROVED #7530): the connector macro runs on Excel for Mac too, and setup is as simple as
// it can be on both. Excel can't run here: the VBA is checked by its text, the helpers by line-for-line TS ports,
// and the Mac's curl call by running the real curl with the macro's own command line and a port of its config.

const ROOT = path.resolve(__dirname, "../../..");
const src = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const ADDR = "https://devbox-1.example/yosched/acme/icu";
const m = connectorMacro(ADDR, "mac");
const L = m.split("\r\n");

const block = (kind: "Sub" | "Function", name: string) => {
  const a = m.search(new RegExp(`(Public|Private) ${kind} ${name}\\(`));
  expect(a, name).toBeGreaterThan(0);
  const b = m.indexOf(`\r\nEnd ${kind}`, a);
  return m.slice(a, b);
};
const sub = (n: string) => block("Sub", n);
const fn = (n: string) => block("Function", n);
const inOrder = (text: string, parts: string[]) => {
  let at = -1;
  for (const p of parts) {
    const i = text.indexOf(p, at + 1);
    expect(i, `"${p}" after position ${at}`).toBeGreaterThan(at);
    at = i;
  }
};
/** For each line: "mac", "win" or "both", from the #If Mac Then / #Else / #End If around it. */
const branchOf = (() => {
  const out: ("mac" | "win" | "both")[] = [];
  let cur: "mac" | "win" | "both" = "both";
  for (const l of L) {
    const t = l.trim();
    if (t === "#If Mac Then") { cur = "mac"; out.push("both"); continue; }
    if (t === "#Else") { cur = "win"; out.push("both"); continue; }
    if (t === "#End If") { cur = "both"; out.push("both"); continue; }
    expect(t.startsWith("#If") || t.startsWith("#ElseIf"), l).toBe(false);
    out.push(cur);
  }
  return out;
})();
/** The procedure each line belongs to (null outside any). */
const procOf = (() => {
  const out: (string | null)[] = [];
  let cur: string | null = null;
  for (const l of L) {
    const s = /^(?:Public |Private )?(?:Sub|Function) (\w+)\(/.exec(l);
    if (s) cur = s[1];
    out.push(cur);
    if (/^End (Sub|Function)$/.test(l)) cur = null;
  }
  return out;
})();
const linesWith = (re: RegExp) => L.map((l, i) => ({ l, i })).filter(({ l }) => re.test(l) && !/^\s*'/.test(l));

describe("card #1041: nothing Windows-only is reachable on a Mac", () => {
  it("every CreateObject is WinHttp, in the Windows branch of WinHttpCall; no ADODB anywhere", () => {
    const c = linesWith(/CreateObject\(/);
    expect(c.length).toBe(1);
    for (const { l, i } of c) {
      expect(l).toContain(`CreateObject("WinHttp.WinHttpRequest.5.1")`);
      expect(branchOf[i], l).toBe("win");
      expect(procOf[i], l).toBe("WinHttpCall");
    }
    expect(m).not.toMatch(/ADODB/i);
  });
  it("Application.Wait only on Windows; the C call only on a Mac; no Dir$ with a wildcard; paths from Sep()", () => {
    for (const { l, i } of linesWith(/Application\.Wait/)) expect(branchOf[i], l).toBe("win");
    const sys = linesWith(/yos_p(open|close)\(/);
    expect(sys.length).toBe(2);
    for (const { l, i } of sys) { expect(branchOf[i], l).toBe("mac"); expect(procOf[i]).toBe("CurlCall"); }
    for (const { l } of linesWith(/Dir\$?\(/)) expect(l, l).not.toMatch(/\*/);
    expect(m).not.toMatch(/Environ\$\("TEMP"\) & "\\/);
    expect(m).not.toContain(`& "\\get-`);
    // The Windows-only folders are read only in the Windows branch; the Mac's only in the Mac branch.
    for (const { l, i } of linesWith(/Environ\$\("(TEMP|LOCALAPPDATA)"\)/)) expect(branchOf[i], l).toBe("win");
    for (const { l, i } of linesWith(/Environ\$\("(TMPDIR|HOME)"\)/)) expect(branchOf[i], l).toBe("mac");
  });
  it("card #1090: the Mac declares popen()/pclose() from libSystem, PtrSafe, in its own branch; never system() or libc.dylib", () => {
    const d = linesWith(/Declare /);
    expect(d.map(({ l }) => l)).toEqual([
      `Private Declare PtrSafe Function yos_popen Lib "/usr/lib/libSystem.B.dylib" Alias "popen" (ByVal command As String, ByVal mode As String) As LongPtr`,
      `Private Declare PtrSafe Function yos_pclose Lib "/usr/lib/libSystem.B.dylib" Alias "pclose" (ByVal file As LongPtr) As Long`,
    ]);
    // Office for Mac refuses a Declare bound to system() by default (AllowVisualBasicToBindToSystem); the
    // /usr/lib/libc.dylib alias is gone since macOS 11 ("File not found" on the owner's Mac).
    expect(linesWith(/libc\.dylib|Alias "system"|yos_system/)).toEqual([]);
    for (const { i } of d) { expect(branchOf[i]).toBe("mac"); expect(procOf[i]).toBeNull(); }
  });
  it("every call to YoSched goes through HttpCall, which refuses a non-ASCII or spaced address or key first", () => {
    for (const { l } of linesWith(/\/api\/connector\//)) expect(l, l).toMatch(/HttpCall\("(GET|POST)", addr & "\/api\/connector\/(ping|file|writes|confirm)"/);
    expect(m.match(/HttpCall\("/g)?.length).toBe(4);
    inOrder(fn("HttpCall"), ["If Not PlainAscii(url) Or Not PlainAscii(key) Then", "Exit Function", "#If Mac Then", "CurlCall(", "#Else", "WinHttpCall(", "#End If"]);
    // Windows keeps today's call: timeouts before Open, a redirect shown and never followed, the key in its header only.
    inOrder(fn("WinHttpCall"), ["http.SetTimeouts", "http.Open method, url, False", "http.Option(6) = False", `http.SetRequestHeader "Authorization", "Bearer " & key`]);
    // A status is read once, in WinHttpCall, into `status`.
    const st = linesWith(/http\.Status/);
    expect(st.length).toBe(1);
    expect(st[0].l.trim()).toBe("status = http.Status");
    expect(procOf[st[0].i]).toBe("WinHttpCall");
  });
});

describe("card #1041: the Mac's curl call", () => {
  const cc = () => fn("CurlCall");
  it("the command line holds only relative names (no key, no address, no folder) and reads no ~/.curlrc", () => {
    const line = linesWith(/^\s*cmd = /);
    expect(line.length).toBe(1);
    expect(line[0].l.trim()).toBe(`cmd = "cd ""$TMPDIR"" && /usr/bin/curl -q -K '" & base & ".cfg' > '" & base & ".out' 2> '" & base & ".err'"`);
    expect(cc()).toMatch(/base = "YoSched-" & Format\$\(Now, "yyyymmddhhnnss"\) & "-" & CStr\(Int\(Rnd \* 1000000\)\)/);
  });
  it("the config file is written before the call and deleted on every path; leftovers are swept first", () => {
    const c = cc();
    inOrder(c, ["SweepCurlFiles tmp", "WriteBytesFile tmp & \"/\" & base & \".cfg\"", "rc = yos_pclose(pipe)", "Cleanup:", "On Error Resume Next", `KillIf tmp & "/" & base & ".cfg"`]);
    const failed = c.slice(c.indexOf("\r\nFailed:"));
    expect(failed).toContain("Resume Cleanup");
    // Card #1090: an error from the C call itself (library not found, or forbidden) is named as such, then cleans up.
    inOrder(c, ["On Error GoTo NoStart", `pipe = yos_popen(cmd, "r")`, "If pipe = 0 Then", `errText = "the Mac did not let Excel start curl"`, "GoTo Cleanup", "End If", "rc = yos_pclose(pipe)", "On Error GoTo Failed", "code = rc \\ 256"]);
    // The pipe is closed right after it opens: nothing between popen and pclose can leave it open.
    const between = c.slice(c.indexOf("rc = yos_pclose(pipe)") - 200, c.indexOf("rc = yos_pclose(pipe)"));
    expect(between.slice(between.indexOf("yos_popen"))).not.toMatch(/Exit Function|WriteBytesFile|FileText/);
    expect(c).toMatch(/pipe As LongPtr/);
    const noStart = c.slice(c.indexOf("\r\nNoStart:"));
    inOrder(noStart, [`errText = "Excel on this Mac could not start curl (" & Err.Description & ")"`, "CurlCall = False", "Resume Cleanup"]);
    // Every Exit Function after the config is written goes through Cleanup.
    const afterWrite = c.slice(c.indexOf("WriteBytesFile tmp"), c.indexOf("\r\nCleanup:"));
    expect(afterWrite).not.toContain("Exit Function");
    const sweep = sub("SweepCurlFiles");
    for (const ext of [".cfg", ".out", ".err", ".body", ".req"]) expect(sweep).toContain(`"${ext}"`);
    expect(sweep).not.toContain(".xlsx");
  });
  it("a body file must sit in the temp folder (a relative name in the config); otherwise the call is refused", () => {
    inOrder(cc(), [`If Left$(bodyPath, Len(tmp) + 1) <> tmp & "/" Then`, `errText = "the file to send is not in Excel's temporary folder"`]);
  });
});

// Line-for-line ports of the VBA helpers.
const cfgQ = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const plainAscii = (s: string) => s.length > 0 && [...s].every((c) => c.charCodeAt(0) >= 33 && c.charCodeAt(0) <= 126);
function curlConfig(o: { method: string; url: string; key: string; accept: string; contentType: string; fileName: string; bodyName: string; reqName: string; maxSeconds: number; base: string }): string {
  let cfg = "silent\nshow-error\nproto = \"=http,https\"\nconnect-timeout = 10\nmax-time = " + o.maxSeconds + "\n" +
    "request = " + cfgQ(o.method) + "\nurl = " + cfgQ(o.url) + "\n" +
    "header = " + cfgQ("Authorization: Bearer " + o.key) + "\nheader = " + cfgQ("Accept: " + o.accept) + "\n";
  if (o.contentType) cfg += "header = " + cfgQ("Content-Type: " + o.contentType) + "\n";
  if (o.fileName) cfg += "header = " + cfgQ("X-YoSched-File-Name: " + o.fileName) + "\n";
  if (o.reqName) cfg += "data-binary = " + cfgQ("@" + o.reqName) + "\n";
  if (o.bodyName) cfg += "data-binary = " + cfgQ("@" + o.bodyName) + "\n";
  cfg += "output = " + cfgQ(o.base + ".body") + "\nwrite-out = \"%{http_code}\"\n";
  return cfg;
}
function utf8Encode(s: string): number[] {
  const b: number[] = [];
  let i = 0;
  while (i < s.length) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i < s.length - 1) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + (c - 0xd800) * 0x400 + (d - 0xdc00); i++; } else c = 0xfffd;
    } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) b.push(c);
    else if (c < 0x800) b.push(0xc0 | Math.floor(c / 0x40), 0x80 | (c & 0x3f));
    else if (c < 0x10000) b.push(0xe0 | Math.floor(c / 0x1000), 0x80 | (Math.floor(c / 0x40) & 0x3f), 0x80 | (c & 0x3f));
    else b.push(0xf0 | Math.floor(c / 0x40000), 0x80 | (Math.floor(c / 0x1000) & 0x3f), 0x80 | (Math.floor(c / 0x40) & 0x3f), 0x80 | (c & 0x3f));
    i++;
  }
  return b;
}
function utf8Decode(b: number[]): string {
  const n = b.length;
  let i = 0, out = "";
  if (n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
  while (i < n) {
    let c = b[i], need: number, minV = 0;
    if (c < 0x80) need = 0;
    else if (c >= 0xc2 && c <= 0xdf) { need = 1; c &= 0x1f; minV = 0x80; }
    else if (c >= 0xe0 && c <= 0xef) { need = 2; c &= 0xf; minV = 0x800; }
    else if (c >= 0xf0 && c <= 0xf4) { need = 3; c &= 0x7; minV = 0x10000; }
    else need = -1;
    if (need === -1) { c = 0xfffd; i++; }
    else if (need === 0) i++;
    else {
      let ok = i + need <= n - 1, k = 1;
      while (ok && k <= need) { if ((b[i + k] & 0xc0) === 0x80) c = c * 0x40 + (b[i + k] & 0x3f); else ok = false; k++; }
      if (ok) { if (c < minV || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) ok = false; }
      if (ok) i += need + 1; else { c = 0xfffd; i++; }
    }
    if (c > 0xffff) out += String.fromCharCode(0xd800 + Math.floor((c - 0x10000) / 0x400), 0xdc00 + ((c - 0x10000) & 0x3ff));
    else out += String.fromCharCode(c);
  }
  return out;
}

describe("card #1041: the helpers' ports", () => {
  it("the ports follow the VBA's own lines", () => {
    inOrder(fn("CfgQ"), [`s = Replace(s, "\\", "\\\\")`, `s = Replace(s, """", "\\""")`, `CfgQ = """" & s & """"`]);
    expect(fn("PlainAscii")).toContain("If c < 33 Or c > 126 Then Exit Function");
    inOrder(fn("Utf8Encode"), ["If c >= &HD800& And c <= &HDBFF& And i < Len(s) Then", "If d >= &HDC00& And d <= &HDFFF& Then", "c = &HFFFD&", "ElseIf c >= &HD800& And c <= &HDFFF& Then", "If c < &H80& Then", "ElseIf c < &H800& Then", "ElseIf c < &H10000 Then"]);
    inOrder(fn("Utf8Decode"), ["If b(0) = &HEF And b(1) = &HBB And b(2) = &HBF Then i = 3", "ElseIf c >= &HC2 And c <= &HDF Then", "ElseIf c >= &HE0 And c <= &HEF Then", "ElseIf c >= &HF0 And c <= &HF4 Then", "If c < minV Or c > &H10FFFF Or (c >= &HD800& And c <= &HDFFF&) Then ok = False"]);
    const cc = fn("CurlCall");
    for (const piece of [`"silent" & vbLf & "show-error" & vbLf & "proto = ""=http,https""" & vbLf`, `"connect-timeout = 10" & vbLf & "max-time = " & CStr(maxSeconds) & vbLf`,
      `"request = " & CfgQ(method) & vbLf & "url = " & CfgQ(url) & vbLf`, `"header = " & CfgQ("Authorization: Bearer " & key) & vbLf & "header = " & CfgQ("Accept: " & accept) & vbLf`,
      `cfg = cfg & "header = " & CfgQ("Content-Type: " & contentType) & vbLf`, `cfg = cfg & "header = " & CfgQ("X-YoSched-File-Name: " & fileName) & vbLf`,
      `cfg = cfg & "data-binary = " & CfgQ("@" & base & ".req") & vbLf`, `cfg = cfg & "data-binary = " & CfgQ("@" & Mid$(bodyPath, Len(tmp) + 2)) & vbLf`,
      `cfg = cfg & "output = " & CfgQ(base & ".body") & vbLf & "write-out = ""%{http_code}""" & vbLf`]) expect(cc, piece).toContain(piece);
  });
  it("UTF-8 out and in matches the platform's encoder on every kind of text", () => {
    const texts = ["", "Jan 2027.xlsx", "Équipe été", "日本語の予定表", "emoji 😀 🏥 pair", "mixed ä€😀a", "\u0000tab\tnl\n", "߿ࠀ￿", "𐍈\u{10ffff}"];
    for (const t of texts) {
      expect(Buffer.from(utf8Encode(t)), t).toEqual(Buffer.from(t, "utf8"));
      expect(utf8Decode([...Buffer.from(t, "utf8")]), t).toBe(t);
      // A journal from the 0.757 macro starts with a byte order mark: skipped.
      expect(utf8Decode([0xef, 0xbb, 0xbf, ...Buffer.from(t, "utf8")]), t).toBe(t);
    }
  });
  it("lone surrogates become U+FFFD (as the platform does); broken bytes never throw and keep the good text", () => {
    for (const t of ["a\ud800b", "\udc00", "end\ud83d"]) expect(Buffer.from(utf8Encode(t))).toEqual(Buffer.from(t, "utf8"));
    for (const bad of [[0x41, 0xc3], [0xe2, 0x82, 0x41], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf8, 0x41], [0xf4, 0x90, 0x80, 0x80], [0x80, 0x42]]) {
      const s = utf8Decode(bad);
      expect(s).toContain("�");
      for (const ok of bad.filter((x) => x === 0x41 || x === 0x42)) expect(s).toContain(String.fromCharCode(ok));
    }
  });
  it("PlainAscii refuses empty, spaces, line breaks and anything past ~; CfgQ round-trips quotes and backslashes", () => {
    expect(["", "a b", "ysk_x\r\n", "ysk_é", "ysk_\t"].map(plainAscii)).toEqual([false, false, false, false, false]);
    expect(plainAscii(`ysk_abc"\\~!`)).toBe(true);
    expect(cfgQ(`a"b\\c`)).toBe(`"a\\"b\\\\c"`);
  });
});

// Delta 1: the list's cell address, exactly as connector-writes.ts makes it (colLetters + row + 1).
const validRef = (s: string) => {
  let i = 0;
  while (i < s.length && /[A-Z]/.test(s[i])) i++;
  if (i < 1 || i > 3) return false;
  const d = s.slice(i);
  if (d.length < 1 || d.length > 7) return false;
  if (/[^0-9]/.test(d)) return false;
  return d[0] !== "0";
};

describe("card #1041 delta 1: strict input from YoSched", () => {
  it("a cell address is 1-3 capital letters and a row with no leading 0; ParseList refuses anything else", () => {
    for (const ok of ["A1", "Z9", "AB12", "XFD1048576", "C1234567"]) expect(validRef(ok), ok).toBe(true);
    for (const bad of ["A1:B2", "A1B2", "AAAA1", "A0", "A01", "a1", "R1C1x", "A12345678", "", "1", "A", "$A$1", "A 1", "Name"]) expect(validRef(bad), bad).toBe(false);
    inOrder(fn("ValidRef"), [`If Not Mid$(s, i, 1) Like "[A-Z]" Then Exit Do`, "If nL < 1 Or nL > 3 Then Exit Function", "If Len(d) < 1 Or Len(d) > 7 Then Exit Function",
      `If d Like "*[!0-9]*" Then Exit Function`, `If Left$(d, 1) = "0" Then Exit Function`, "ValidRef = True"]);
    expect(fn("ParseList")).toContain("If Not ValidRef(gRef(i)) Then Exit Function");
    expect(fn("ParseList")).not.toContain(`Like "[A-Z]*#"`);
  });
  it("a cell is only ever one cell", () => {
    inOrder(fn("SheetCell"), ["Set r = ws.Range(gRef(i))", "n = r.Cells.CountLarge", "If n <> 1 Then Exit Function", "Set SheetCell = r"]);
  });
  it("JsonText decodes \\u only with four hex digits, and keeps anything else as it is", () => {
    inOrder(fn("JsonText"), [`If h Like "[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]" Then`, `out = out & ChrW$(CLng("&H" & h))`, "Else", `out = out & "\\u"`]);
  });
  it("an empty file reads as 0 bytes (no ReDim to -1); a body of 0 bytes is still sent", () => {
    inOrder(fn("ReadBytesFile"), ["n = LOF(f)", "If n > 0 Then", "ReDim b(0 To n - 1)"]);
    inOrder(fn("WinHttpCall"), ["n = ReadBytesFile(bodyPath, b)", "If n > 0 Then", "http.Send b", "http.Send \"\""]);
  });
});

describe("card #1041: real curl with the macro's command line and config", () => {
  let server: http.Server;
  let port = 0;
  const seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), "yosched-1041-"));
  const tmp = path.join(dir, "Excel tmp folder");
  const home = path.join(dir, "home");
  beforeAll(async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(tmp); mkdirSync(home);
    // A ~/.curlrc that would break every call if it were read (-q must stop it).
    writeFileSync(path.join(home, ".curlrc"), "url = \"http://192.0.2.1/never\"\nheader = \"X-From-Curlrc: 1\"\n");
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        if (req.url?.endsWith("/redirect")) { res.writeHead(302, { Location: "/yosched/login" }); res.end(); return; }
        if (req.url?.endsWith("/hang")) return; // never answers
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, person: "Équipe 😀" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

  /** The macro's own `cmd = …` line, evaluated for this base name. */
  const commandFor = (base: string) => {
    const rhs = L.find((l) => /^\s*cmd = /.test(l))!.trim().slice("cmd = ".length);
    return rhs.split(" & base & ").map((part) => part.slice(1, -1).replace(/""/g, '"')).join(base);
  };
  const run = (base: string, cfg: string) => {
    writeFileSync(path.join(tmp, base + ".cfg"), cfg);
    return new Promise<{ code: number }>((resolve) => {
      execFile("/bin/sh", ["-c", commandFor(base)], { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp + "/" } as unknown as NodeJS.ProcessEnv, timeout: 20_000 }, (err) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0 });
      });
    });
  };
  const read = (base: string, ext: string) => (existsSync(path.join(tmp, base + ext)) ? readFileSync(path.join(tmp, base + ext)) : null);
  const KEY = `ysk_0123456789abcdef_"quoted"\\back`;

  it("GET: the key arrives only in Authorization, byte-exact; the status and a UTF-8 body come back; ~/.curlrc is not read", async () => {
    const base = "YoSched-20261218120000-1";
    const r = await run(base, curlConfig({ method: "GET", url: `http://127.0.0.1:${port}/yosched/acme/icu/api/connector/ping`, key: KEY, accept: "application/json", contentType: "", fileName: "", bodyName: "", reqName: "", maxSeconds: 60, base }));
    expect(r.code).toBe(0);
    expect(read(base, ".out")!.toString()).toBe("200");
    expect(utf8Decode([...read(base, ".body")!])).toBe(JSON.stringify({ ok: true, person: "Équipe 😀" }));
    const s = seen.at(-1)!;
    expect([s.method, s.url]).toEqual(["GET", "/yosched/acme/icu/api/connector/ping"]);
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.headers.accept).toBe("application/json");
    expect(s.headers["x-from-curlrc"]).toBeUndefined();
    expect(commandFor(base)).not.toContain(KEY);
  });
  it("POST a file: the bytes arrive exactly, with the content type and the encoded file name", async () => {
    const base = "YoSched-20261218120000-2";
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) & 0xff));
    writeFileSync(path.join(tmp, base + "-send.xlsx"), bytes);
    const name = utf8Encode("Planning été.xlsx").map((c) => ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || [45, 46, 95, 126].includes(c) ? String.fromCharCode(c) : "%" + c.toString(16).toUpperCase().padStart(2, "0"))).join("");
    const r = await run(base, curlConfig({ method: "POST", url: `http://127.0.0.1:${port}/x/api/connector/file`, key: KEY, accept: "application/json", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileName: name, bodyName: base + "-send.xlsx", reqName: "", maxSeconds: 120, base }));
    expect(r.code).toBe(0);
    const s = seen.at(-1)!;
    expect(s.method).toBe("POST");
    expect(s.body.equals(bytes)).toBe(true);
    expect(s.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(decodeURIComponent(s.headers["x-yosched-file-name"] as string)).toBe("Planning été.xlsx");
  });
  it("POST a text body (the confirm) from its .req file", async () => {
    const base = "YoSched-20261218120000-3";
    writeFileSync(path.join(tmp, base + ".req"), `{"exportId":"e1"}`);
    const r = await run(base, curlConfig({ method: "POST", url: `http://127.0.0.1:${port}/x/api/connector/confirm`, key: KEY, accept: "application/json", contentType: "application/json", fileName: "", bodyName: "", reqName: base + ".req", maxSeconds: 60, base }));
    expect(r.code).toBe(0);
    expect(seen.at(-1)!.body.toString()).toBe(`{"exportId":"e1"}`);
  });
  it("a redirect is reported, never followed", async () => {
    const before = seen.length;
    const base = "YoSched-20261218120000-4";
    const r = await run(base, curlConfig({ method: "GET", url: `http://127.0.0.1:${port}/x/redirect`, key: KEY, accept: "application/json", contentType: "", fileName: "", bodyName: "", reqName: "", maxSeconds: 60, base }));
    expect(r.code).toBe(0);
    expect(read(base, ".out")!.toString()).toBe("302");
    expect(seen.length).toBe(before + 1);
  });
  it("no server: curl exits non-zero and its .err says why; a server that never answers stops at max-time", async () => {
    const dead = "YoSched-20261218120000-5";
    const r = await run(dead, curlConfig({ method: "GET", url: "http://127.0.0.1:9/x", key: KEY, accept: "application/json", contentType: "", fileName: "", bodyName: "", reqName: "", maxSeconds: 60, base: dead }));
    expect(r.code).not.toBe(0);
    expect(read(dead, ".err")!.toString()).toMatch(/^curl: \(7\)/);
    const hang = "YoSched-20261218120000-6";
    const h = await run(hang, curlConfig({ method: "GET", url: `http://127.0.0.1:${port}/x/hang`, key: KEY, accept: "application/json", contentType: "", fileName: "", bodyName: "", reqName: "", maxSeconds: 1, base: hang }));
    expect(h.code).toBe(28);
  }, 30_000);
  it("only http and https: a file: address is refused by curl itself", async () => {
    const base = "YoSched-20261218120000-7";
    const r = await run(base, curlConfig({ method: "GET", url: "file:///etc/hostname", key: KEY, accept: "application/json", contentType: "", fileName: "", bodyName: "", reqName: "", maxSeconds: 60, base }));
    expect(r.code).not.toBe(0);
    expect(read(base, ".body")).toBeNull();
    expect(readdirSync(tmp).length).toBeGreaterThan(0);
  });
});

describe("card #1041: simple setup (owner, 2026-12-18)", () => {
  it("only five macros are public, each behind the busy guard that is cleared on every exit", () => {
    const pub = L.filter((l) => /^Public Sub /.test(l)).map((l) => /^Public Sub (\w+)/.exec(l)![1]);
    expect(pub.sort()).toEqual(["YoSchedForget", "YoSchedGetFromYoSched", "YoSchedSendWorkbook", "YoSchedSetup", "YoSchedTestConnection"]);
    for (const [p, run] of [["YoSchedSetup", "RunSetup"], ["YoSchedTestConnection", "RunTest"], ["YoSchedSendWorkbook", "RunSend"], ["YoSchedGetFromYoSched", "RunGet"], ["YoSchedForget", "RunForget"]]) {
      const s = sub(p);
      inOrder(s, ["If gBusy Then", "Exit Sub", "gBusy = True", "On Error GoTo Stray", `\r\n    ${run}\r\n`, "gBusy = False", "Exit Sub", "Stray:", "gBusy = False"]);
    }
  });
  it("Setup asks once (the key), tests the connection itself, then adds the buttons and offers the save", () => {
    const s = sub("RunSetup");
    expect(s.match(/InputBox\(/g)?.length).toBe(1);
    expect(s).toContain("addr = DEFAULT_ADDRESS");
    inOrder(s, ["key = CleanKey(InputBox(", `If Left$(key, 4) <> "ysk_" Or Not PlainAscii(key) Then`, `SaveSetting APP_NAME, SECTION_NAME, "Address", addr`, `SaveSetting APP_NAME, SECTION_NAME, "Key", key`,
      "msg = PingText(addr, key, ok)", "If Not ok Then", "Run YoSchedSetup again", "Exit Sub", "note = AddButtons()", "OfferSave"]);
    expect(fn("CleanKey")).toMatch(/Replace\(.*vbCr/);
  });
  it("the button sheet goes only into the macro's own workbook, replaces its buttons on a re-run, and is skipped for a hidden one", () => {
    const a = fn("AddButtons");
    expect(a).not.toMatch(/ActiveWorkbook/);
    inOrder(a, ["If Not BookVisible(ThisWorkbook) Then", "Exit Function", "If Len(ThisWorkbook.Path) > 0 And Not IsConnectorBook(ThisWorkbook) Then", "Choose No if this is your schedule workbook",
      "For i = ws.Buttons.Count To 1 Step -1", "ws.Buttons(i).Delete", "ws.Buttons.Add(", `MarkConnectorBook`]);
    for (const mac of ["YoSchedTestConnection", "YoSchedSendWorkbook", "YoSchedGetFromYoSched", "YoSchedSetup"]) expect(a).toContain(`"${mac}"`);
    inOrder(sub("OfferSave"), ["If Len(ThisWorkbook.Path) > 0 Then Exit Sub", "GetSaveAsFilename", "FileFormat:=52", `Excel Macro-Enabled Workbook (.xlsm)`]);
  });
  it("Send and Get act on the chosen workbook: the connector's own is never sent; recovery uses the chosen one (#7530)", () => {
    expect(m.match(/ActiveWorkbook/g)?.length).toBe(1);
    expect(fn("TargetWorkbook")).toContain("Set w = ActiveWorkbook");
    inOrder(sub("RunSend"), ["Set wb = TargetWorkbook(", "If wb Is Nothing Then Exit Sub", "If wb.HasPassword Then"]);
    inOrder(sub("RunGet"), ["Set wb = TargetWorkbook(", "If wb Is Nothing Then Exit Sub", "If Len(JournalFolder()) = 0 Then", "If Len(FirstJournal()) > 0 Then", "RecoverJournal wb", "If Len(wb.Path) = 0 Then"]);
    const rj = sub("RecoverJournal");
    expect(rj).toMatch(/^Private Sub RecoverJournal\(ByVal wb As Workbook\)/);
    expect(rj).toContain("StrComp(wb.FullName, fullName, vbTextCompare) <> 0");
  });
  it("the workbook choice (a port): the connector's own active → the one other visible, a pick among several, or none", () => {
    type B = { name: string; visible: boolean; isThis: boolean };
    const choose = (active: B | null, thisIsConnector: boolean, books: B[], answer: { yes: boolean; pick: string }) => {
      if (active && !(active.isThis && thisIsConnector)) return active.name;
      const c = books.filter((b) => !b.isThis && b.visible);
      if (c.length === 0) return null;
      if (c.length === 1) return answer.yes ? c[0].name : null;
      const n = /^\d{1,3}$/.test(answer.pick.trim()) ? Number(answer.pick.trim()) : 0;
      return n >= 1 && n <= c.length ? c[n - 1].name : null;
    };
    const conn: B = { name: "YoSched Connector.xlsm", visible: true, isThis: true };
    const sched: B = { name: "Schedule.xlsx", visible: true, isThis: false };
    const other: B = { name: "Other.xlsx", visible: true, isThis: false };
    const personal: B = { name: "PERSONAL.XLSB", visible: false, isThis: false };
    expect(choose(sched, true, [conn, sched, personal], { yes: true, pick: "" })).toBe("Schedule.xlsx");
    expect(choose(conn, true, [conn, sched, personal], { yes: true, pick: "" })).toBe("Schedule.xlsx");
    expect(choose(conn, true, [conn, sched], { yes: false, pick: "" })).toBeNull();
    expect(choose(conn, true, [conn, sched, other], { yes: true, pick: "2" })).toBe("Other.xlsx");
    expect(choose(conn, true, [conn, sched, other], { yes: true, pick: "3" })).toBeNull();
    expect(choose(conn, true, [conn, personal], { yes: true, pick: "" })).toBeNull();
    // A module imported into the schedule workbook itself (no button sheet): it acts on that workbook, as before.
    expect(choose({ ...sched, isThis: true }, false, [{ ...sched, isThis: true }], { yes: true, pick: "" })).toBe("Schedule.xlsx");
    const t = fn("TargetWorkbook");
    inOrder(t, ["Set w = ActiveWorkbook", "If Not w Is ThisWorkbook Or Not IsConnectorBook(ThisWorkbook) Then", "For Each w In Application.Workbooks", "If Not w Is ThisWorkbook Then", "If BookVisible(w) Then",
      "If n = 0 Then", "Open your schedule workbook first", "ElseIf n = 1 Then", "vbYesNo", "Else", "InputBox(", `If pick Like "#" Or pick Like "##" Or pick Like "###" Then`]);
  });
  it("Send's browser link can't turn a sent workbook into \"Could not send\"", () => {
    const s = sub("RunSend");
    inOrder(s, ["If status = 200 Then", "= vbYes Then", "On Error Resume Next", "wb.FollowHyperlink addr", "On Error GoTo Failed"]);
  });
  it("the save proof's two-second gap and the journal's files work on both", () => {
    expect(fn("SaveProven")).toContain("WaitSeconds 2");
    expect(fn("SaveProven")).not.toContain("Application.Wait");
    inOrder(sub("JournalWrite"), ["EnsureFolder JournalFolder()", "n = Utf8Encode(s, b)", "WriteBytesFile path, b, n"]);
    inOrder(fn("JournalRead"), ["n = ReadBytesFile(path, b)", "JournalRead = Utf8Decode(b, n)"]);
    inOrder(sub("WriteBytesFile"), ["If FileExists(path) Then Kill path", "Open path For Binary Access Write As #f", "Put #f, , b", "Close #f", "If en <> 0 Then Err.Raise en"]);
    // Review #7534: an error from Close itself (the buffered bytes are written then) is raised too.
    inOrder(sub("WriteBytesFile"), ["en = Err.Number", "Err.Clear", "Close #f", "If en = 0 And Err.Number <> 0 Then", "en = Err.Number", "If en <> 0 Then Err.Raise en, , ed"]);
  });
  it("review #7534: an unreadable journal folder is an error, never \"no journal\" (Forget and Get keep their state)", () => {
    inOrder(fn("FolderExists"), ["On Error GoTo Nope", "a = GetAttr(path)", "Exit Function", "Nope:", "If en = 70 Or en = 75 Then Err.Raise en, , ed"]);
    // FirstJournal has no handler of its own, so the error reaches the public macro's Stray: nothing is forgotten or changed.
    expect(fn("FirstJournal")).not.toContain("On Error");
    inOrder(sub("RunForget"), ["If Len(FirstJournal()) > 0 Then", "DeleteSetting"]);
    expect(sub("RunForget").slice(0, sub("RunForget").indexOf("If Len(FirstJournal()) > 0 Then"))).not.toContain("On Error");
  });
  it("messages name no platform's user; the header names the computer it was made for (card #1042)", () => {
    expect(m).not.toContain("Windows user");
    expect(m).toContain("' YoSched spreadsheet connector (desktop Excel for Mac).");
  });
  it("delta 1: Forget refuses while a Get is unfinished, asks, and says the key still works until revoked; no button for it", () => {
    // #7532 NOTE: settings stay until it is known that no journal is left (no folder known → refuse).
    inOrder(sub("RunForget"), ["If Len(JournalFolder()) = 0 Then", "Exit Sub", "If Len(FirstJournal()) > 0 Then", "Exit Sub", "vbDefaultButton2", "DeleteSetting APP_NAME, SECTION_NAME", "until you revoke it in YoSched"]);
    expect(fn("AddButtons")).not.toContain(`"YoSchedForget"`);
  });
  it("delta 1 (#7532 NOTE): Setup warns on an http:// address BEFORE the key first travels; a LAN install stays allowed", () => {
    inOrder(sub("RunSetup"), [`If LCase$(Left$(addr, 7)) = "http://" Then`, "unencrypted", "vbDefaultButton2", "Exit Sub", `SaveSetting APP_NAME, SECTION_NAME, "Key", key`, "msg = PingText(addr, key, ok)"]);
  });
  it("the dialog shows the steps for the person's own computer and no Developer tab (card #1042: no other platform's)", () => {
    const d = src("src/app/connector-dialog.tsx");
    expect(d).not.toContain("on your Windows computer");
    expect(d).not.toMatch(/Developer ›/);
    for (const t of ["Alt+F11", "Alt+F8", "Tools › Macro › Visual Basic Editor", "Tools › Macro › Macros", "File › Import File", "YoSchedSetup"]) expect(d, t).toContain(t);
    expect(d).toMatch(/export function isMacPlatform\(/);
  });
  it("isMacPlatform: a Mac by platform or user agent; Windows, iPad-as-Mac aside, is not", async () => {
    const { isMacPlatform } = await import("@/app/connector-dialog");
    expect(isMacPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "MacIntel")).toBe(true);
    expect(isMacPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2)", "")).toBe(true);
    expect(isMacPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32")).toBe(false);
    expect(isMacPlatform("Mozilla/5.0 (X11; Linux x86_64)", "Linux x86_64")).toBe(false);
    expect(isMacPlatform("", "")).toBe(false);
  });
});
