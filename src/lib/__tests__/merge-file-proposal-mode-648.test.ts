import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MERGE_SETTINGS_DEFAULTS, mergeSettingsFromRow, parseMergeSettings } from "../merge-settings";

// Card #648 slice 6: "File values on the schedule" (Settings › File merge). The default ignores a
// waiting file value until someone approves it; "prefer" makes it a soft preference of the
// auto-scheduler.

describe("the file proposal mode setting (card #648 slice 6)", () => {
  it("defaults to ignore until approved", () => {
    expect(MERGE_SETTINGS_DEFAULTS.fileProposalMode).toBe("ignore");
    expect(mergeSettingsFromRow(null).fileProposalMode).toBe("ignore");
  });

  it("a save takes ignore or prefer and refuses anything else", () => {
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, fileProposalMode: "prefer" })).toMatchObject({ ok: true, value: { fileProposalMode: "prefer" } });
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, fileProposalMode: "soft" }).ok).toBe(false);
    const { fileProposalMode: _omit, ...missing } = MERGE_SETTINGS_DEFAULTS;
    void _omit;
    expect(parseMergeSettings(missing).ok).toBe(false);
  });

  it("a stored value that is no longer valid reads as ignore", () => {
    expect(mergeSettingsFromRow({ fileProposalMode: "bogus" }).fileProposalMode).toBe("ignore");
    expect(mergeSettingsFromRow({ fileProposalMode: "prefer" }).fileProposalMode).toBe("prefer");
  });

  it("the column is added with the default, and the Settings page offers the choice", () => {
    const schema = readFileSync(join(__dirname, "../../../prisma/schema.prisma"), "utf8");
    expect(schema).toMatch(/fileProposalMode\s+String\s+@default\("ignore"\)/);
    const mig = readFileSync(join(__dirname, "../../../prisma/migrations/20261223000000_merge_file_proposal_mode_648/migration.sql"), "utf8");
    expect(mig).toContain(`ALTER TABLE "merge_settings" ADD COLUMN "fileProposalMode" TEXT NOT NULL DEFAULT 'ignore';`);
    const ui = readFileSync(join(__dirname, "../../app/settings/file-merge-section.tsx"), "utf8");
    expect(ui).toContain(`set("fileProposalMode"`);
    expect(ui).toContain("Ignore until approved");
    expect(ui).toContain("Prefer the file&apos;s value");
  });
});
