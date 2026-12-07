// Card #796 S5b: the Admin home's automatic backup notices: waiting for the server's key (worded for who reads it),
// and the schedules off with nobody's choice, each with Turn on, shown to server administrators only.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutoBackupNotices, OFF_HEADING, TURN_ON_ROUTE, WAITING_OTHERS, WAITING_SERVER_ADMIN } from "../auto-backup-notices";

const off = [{ id: "s1", name: "ICU", companyName: "North", href: "/admin/north/icu" }];
const html = (notices: { waitingForServerKey: boolean; off: typeof off }, isServerAdmin: boolean) =>
  renderToStaticMarkup(createElement(AutoBackupNotices, { notices, isServerAdmin }));

describe("the Admin home's automatic backup notices", () => {
  it("shows nothing when nothing needs a person", () => {
    expect(html({ waitingForServerKey: false, off: [] }, true)).toBe("");
  });
  it("says the backups wait for the server's key, worded for who reads it", () => {
    expect(html({ waitingForServerKey: true, off: [] }, true)).toContain(WAITING_SERVER_ADMIN.replace("'", "&#x27;"));
    expect(html({ waitingForServerKey: true, off: [] }, false)).toContain(WAITING_OTHERS.replace("'", "&#x27;"));
    expect(WAITING_OTHERS).toContain("until a server administrator makes it in Admin › Server");
  });
  it("lists the schedules off with nobody's choice, with Turn on, for server administrators only", () => {
    const a = html({ waitingForServerKey: false, off }, true);
    expect(a).toContain(OFF_HEADING);
    expect(a).toContain('data-auto-off="s1"');
    expect(a).toContain("North › ICU");
    expect(a).toContain(">Turn on</button>");
    expect(html({ waitingForServerKey: false, off }, false)).toBe("");
    expect(TURN_ON_ROUTE).toBe("/api/server/backup/auto/schedule-on");
  });
  it("the page passes the list only to server administrators", () => {
    const src = readFileSync(path.join(__dirname, "../page.tsx"), "utf8");
    expect(src).toContain("<AutoBackupNotices notices={isServerAdmin ? notices : { ...notices, off: [] }} isServerAdmin={isServerAdmin} />");
  });
});
