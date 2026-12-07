// Card #796 S4b: the company page's "Automatic backup" section: what it does in plain words, switching it on (the
// company's administrators) and off (a server administrator only, decision #116), its time, zone and keep counts,
// and the company's saved files, each with Download.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CompanyAutoView } from "@/lib/backup/company-auto";
import { CompanyAutoSection, companyAutoBody, companyAutoSentence, companyFileHref, fetchCompanyBackups, formAfterRead, viewAnswer } from "../[company]/company-auto";

const NOW = new Date("2026-12-07T12:00:00Z");
const server = { keyId: "5555555555555555", createdAt: "2026-11-17T01:00:00.000Z" };
const company = { keyId: "cccccccccccccccc", createdAt: "2026-12-01T01:00:00.000Z" };
const base: CompanyAutoView = {
  enabled: true, chosen: true, autoTime: null, timeZone: null, effectiveTime: "01:00", zone: "UTC", version: "2026-12-07T10:00:00.000Z",
  keepDaily: 7, keepWeekly: 4, keepMonthly: 12, lockedTo: { server, company: null },
  lastSuccessAt: "2026-12-07T01:00:05.000Z", lastAttemptAt: "2026-12-07T01:00:00.000Z", lastError: null, health: null,
  autoFiles: 2, folderError: null, canSwitchOff: false,
};
const files = [
  { name: "YoSched auto 2026-12-07 0100 UTC.yosched-backup", bytes: 2048, modifiedAt: "2026-12-07T01:00:05.000Z" },
  { name: "YoSched auto 2026-12-06 0100 UTC.yosched-backup", bytes: 1900, modifiedAt: "2026-12-06T01:00:04.000Z" },
];
const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const render = (view: CompanyAutoView, load: unknown = { ok: true, files }) =>
  renderToStaticMarkup(createElement(CompanyAutoSection, { companyId: "co 1", initial: { view, files: load } } as never));
const buttons = (html: string) => (html.match(/<button\b[^>]*>[^<]*<\/button>/g) ?? []).map((b) => b.replace(/<[^>]+>/g, ""));

describe("card #796 S4b: the company's automatic backup sentence", () => {
  it("says when it runs, whose time it is, and that it is off", () => {
    expect(companyAutoSentence(base, NOW)).toBe("Automatic backups of the company are on: every day at 01:00 UTC, the server's time.");
    expect(companyAutoSentence({ ...base, autoTime: "06:30", effectiveTime: "06:30" }, NOW)).toBe("Automatic backups of the company are on: every day at 06:30 UTC, in the server's time zone.");
    expect(companyAutoSentence({ ...base, autoTime: "06:30", effectiveTime: "06:30", timeZone: "America/New_York", zone: "America/New_York" }, NOW))
      .toBe("Automatic backups of the company are on: every day at 06:30 EST.");
    expect(companyAutoSentence({ ...base, enabled: false }, NOW)).toBe("Automatic backups of the company are off.");
  });
});

describe("card #796 S4b: what Save sends", () => {
  it("a blank time or the server's zone is null (the server's), the keep counts are numbers, with the version the page showed", () => {
    expect(companyAutoBody({ autoTime: " ", timeZone: "", keepDaily: "7", keepWeekly: "4", keepMonthly: "12" }, "v1"))
      .toEqual({ autoTime: null, timeZone: null, keepDaily: 7, keepWeekly: 4, keepMonthly: 12, versionAtLoad: "v1" });
    expect(companyAutoBody({ autoTime: "06:30 ", timeZone: "America/New_York", keepDaily: "3", keepWeekly: "0", keepMonthly: "1" }, null))
      .toEqual({ autoTime: "06:30", timeZone: "America/New_York", keepDaily: 3, keepWeekly: 0, keepMonthly: 1, versionAtLoad: null });
  });
});

describe("card #796 S4b: the section", () => {
  it("on, for a company administrator: no Switch off, and says who can", () => {
    const html = render(base);
    const t = text(html);
    expect(html).toContain('data-company-auto=""');
    expect(t).toContain("Automatic backups of the company are on: every day at 01:00 UTC, the server's time.");
    expect(t).toContain("names and email addresses");
    expect(t).toContain("Locked with the server's key (made Nov 17, 2026). Its key file opens them.");
    expect(buttons(html)).not.toContain("Switch off");
    expect(buttons(html)).not.toContain("Switch on");
    expect(t).toContain("Only a server administrator can switch them off.");
  });
  it("on, for a server administrator: Switch off; off: Switch on, for anyone who manages the company", () => {
    expect(buttons(render({ ...base, canSwitchOff: true }))).toContain("Switch off");
    expect(buttons(render({ ...base, enabled: false }))).toContain("Switch on");
    expect(text(render({ ...base, enabled: false }))).not.toContain("Only a server administrator can switch them off.");
  });
  it("shows the last backup, a failure, the health warning, the folder error, and the company's key when it locks the files", () => {
    const t = text(render({ ...base, lastError: "disk full", lastAttemptAt: "2026-12-07T02:00:00.000Z", health: "The last automatic backup failed",
      folderError: "The backup folder can't be read (EACCES)", lockedTo: { server, company } }));
    expect(t).toContain("Last automatic backup: Mon 2026-12-07 01:00 UTC; last try Mon 2026-12-07 02:00 UTC failed: disk full.");
    expect(t).toContain("The last automatic backup failed.");
    expect(t).toContain("The backup folder can't be read (EACCES).");
    expect(t).toContain("Locked with the server's key (made Nov 17, 2026) and the company's key (made Dec 1, 2026). Either key file opens them.");
    expect(text(render({ ...base, lastSuccessAt: null }))).toContain("Last automatic backup: never.");
  });
  it("the form shows the company's own time and zone, or the server's", () => {
    const html = render(base);
    expect(html).toMatch(/<input[^>]*placeholder="01:00"[^>]*value=""/);
    expect(html).toMatch(/<option value="" selected="">The server&#x27;s time zone \(UTC\)<\/option>/);
    const own = render({ ...base, autoTime: "06:30", effectiveTime: "06:30", timeZone: "America/New_York", zone: "America/New_York" });
    expect(own).toMatch(/<input[^>]*value="06:30"/);
    expect(own).toMatch(/<option value="America\/New_York" selected="">America\/New_York<\/option>/);
    expect(buttons(own)).toContain("Save");
  });
  it("lists the saved files, each with Download to its own address; none; an error; reading", () => {
    const html = render(base);
    const links = html.match(/<a\b[^>]*>Download<\/a>/g) ?? [];
    expect(links).toHaveLength(2);
    expect(links[0]).toContain(`href="/yosched/api/dir/companies/backup-auto/file?companyId=co%201&amp;name=YoSched%20auto%202026-12-07%200100%20UTC.yosched-backup"`);
    expect(links[0]).toMatch(/\bdownload=""/);
    expect(text(html)).toContain("2.0 KB");
    expect(text(render(base, { ok: true, files: [] }))).toContain("No automatic backups of the company on this server yet.");
    expect(text(render(base, { ok: false, error: "That didn't work. Try again." }))).toContain("That didn't work. Try again.");
    expect(text(render(base, null))).toContain("Reading the saved backups…");
  });
  it("the file address and the list's address", async () => {
    expect(companyFileHref("co 1", "a b.yosched-backup")).toBe("/yosched/api/dir/companies/backup-auto/file?companyId=co%201&name=a%20b.yosched-backup");
    const calls: string[] = [];
    const ok = (body: unknown, status = 200) => async (u: string) => { calls.push(u); return new Response(JSON.stringify(body), { status }); };
    expect(await fetchCompanyBackups("co 1", ok({ files }))).toEqual({ ok: true, files });
    expect(calls[0]).toBe("/yosched/api/dir/companies/backup-auto/files?companyId=co%201");
    expect(await fetchCompanyBackups("co1", ok({ files: [{ name: 3 }] }))).toMatchObject({ ok: false });
    expect(await fetchCompanyBackups("co1", ok({ error: "Forbidden" }, 403))).toEqual({ ok: false, error: "Forbidden" });
  });
  it("the company page shows the section, read again whenever the company's key changes (review #5317)", () => {
    const src = readFileSync(path.join(__dirname, "../[company]/company-view.tsx"), "utf8");
    expect(src).toMatch(/<CompanyKeySection companyId=\{company\.id\} onChanged=\{\(\) => setKeyRev\(\(n\) => n \+ 1\)\} \/>/);
    expect(src).toMatch(/<CompanyAutoSection companyId=\{company\.id\} refresh=\{keyRev\} \/>/);
    const auto = readFileSync(path.join(__dirname, "../[company]/company-auto.tsx"), "utf8");
    expect(auto).toMatch(/\}, \[companyId, refresh\]\);/);
    // The key section tells the page after each change it made (make, check, remove), never after a refusal.
    const key = readFileSync(path.join(__dirname, "../[company]/company-key.tsx"), "utf8");
    expect(key.match(/onChanged\?\.\(\)/g)).toHaveLength(2);
    expect(key).toMatch(/setNote\(done\);\n\s*onChanged\?\.\(\);/);
    expect(key).toMatch(/await reload\(\);\n\s*onChanged\?\.\(\);/);
  });
});

describe("card #796 S4b: a broken or cut-off answer is an error, never a hang (review #5317)", () => {
  const res = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });
  it("reads the view, or says why not", async () => {
    expect(await viewAnswer(res(JSON.stringify(base)))).toEqual({ view: base });
    expect(await viewAnswer(null)).toEqual({ error: "The server couldn't be reached. Try again." });
    expect(await viewAnswer(res('{"enabled": tr'))).toEqual({ error: "The server's answer couldn't be read. Reload the page." });
    expect(await viewAnswer(res(JSON.stringify({ enabled: "yes" })))).toEqual({ error: "The server's answer couldn't be read. Reload the page." });
    expect(await viewAnswer(res("null"))).toEqual({ error: "The server's answer couldn't be read. Reload the page." });
    expect(await viewAnswer(res(JSON.stringify({ error: "Forbidden" }), 403))).toEqual({ error: "Forbidden", status: 403 });
    expect(await viewAnswer(res("<html>", 502))).toEqual({ error: "The server answered 502", status: 502 });
  });
});

describe("card #796 S4b: an unsaved change survives a reread (review #5322)", () => {
  const saved = { autoTime: "", timeZone: "", keepDaily: "7", keepWeekly: "4", keepMonthly: "12" };
  const draft = { ...saved, autoTime: "06:30" };
  it("a reread after the key changed (same settings, even a new version) keeps the draft", () => {
    expect(formAfterRead(draft, base, { ...base, lockedTo: { server, company } })).toEqual(draft);
    expect(formAfterRead(draft, base, { ...base, enabled: false, version: "2026-12-07T11:00:00.000Z" })).toEqual(draft);
  });
  it("settings saved elsewhere replace the draft (it was made from the old ones)", () => {
    expect(formAfterRead(draft, base, { ...base, keepDaily: 3, version: "2026-12-07T11:00:00.000Z" })).toEqual({ ...saved, keepDaily: "3" });
    expect(formAfterRead(draft, base, { ...base, timeZone: "America/New_York", zone: "America/New_York" })).toEqual({ ...saved, timeZone: "America/New_York" });
  });
  it("no draft, or nothing read before: the form shows what is saved", () => {
    expect(formAfterRead(saved, base, { ...base, keepDaily: 3 })).toEqual({ ...saved, keepDaily: "3" });
    expect(formAfterRead(null, null, base)).toEqual(saved);
    expect(formAfterRead(draft, null, base)).toEqual(saved);
  });
  it("only Save's own answer replaces the form outright; every other answer goes through formAfterRead", () => {
    const src = readFileSync(path.join(__dirname, "../[company]/company-auto.tsx"), "utf8");
    expect(src.match(/setForm\(formOf\(/g)).toBeNull();
    expect(src).toMatch(/"save", "Saved\.", false\)/);
  });
});
