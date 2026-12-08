import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #613 slice 3b: "Import a company" (Move a company in) shows one choice when the checked file carries
// everyone's sign-in details, and lists the people who keep this server's password, after the check and after
// the import.

const ROOT = path.resolve(__dirname, "../../../..");
const view = () => readFileSync(path.join(ROOT, "src/app/admin/companies-view.tsx"), "utf8");
const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("card #613 3b: the sign-ins choice", () => {
  it("two labeled radios posted as signIns, \"Carry their sign-ins\" chosen by default", async () => {
    const { SignInsChoice } = await import("@/app/admin/company-import-signins");
    const html = renderToStaticMarkup(createElement(SignInsChoice));
    const radios = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(2);
    expect(radios[0]).toMatch(/name="signIns"/);
    expect(radios[0]).toMatch(/value="carry"/);
    expect(radios[0]).toMatch(/checked=""/);
    expect(radios[1]).toMatch(/name="signIns"/);
    expect(radios[1]).toMatch(/value="fresh"/);
    expect(radios[1]).not.toMatch(/checked/);
    // Each radio sits inside its own label.
    expect(html.match(/<label\b[^>]*><input[^>]*type="radio"/g)).toHaveLength(2);
    expect(text(html)).toContain("Carry their sign-ins");
    expect(text(html)).toContain("Start fresh");
    expect(text(html)).toContain("no password and two-factor sign-in off");
  });

  it("the people kept here: the owner's wording, each name and email; nothing at all when there is nobody", async () => {
    const { KeptHereList } = await import("@/app/admin/company-import-signins");
    const html = text(renderToStaticMarkup(createElement(KeptHereList, { people: [{ email: "User-6@Example.com", name: "Casey Doctor" }, { email: "user-1@example.com", name: "Alex Admin" }] })));
    expect(html).toContain("These people already sign in on this server. They keep this server's password; tell them.");
    expect(html).toContain("Casey Doctor");
    expect(html).toContain("User-6@Example.com");
    expect(html).toContain("Alex Admin");
    expect(html).toContain("data-company-kept-here");
    expect(renderToStaticMarkup(createElement(KeptHereList, { people: [] }))).toBe("");
  });

  it("the result's line about re-added people follows the choice the import used", async () => {
    const { reAddedLine } = await import("@/app/admin/company-import-signins");
    expect(reAddedLine("carry")).toContain("with the password and two-factor sign-in they had there");
    expect(reAddedLine(undefined)).toBe(reAddedLine("carry"));
    expect(reAddedLine("fresh")).toContain("with no password");
    expect(reAddedLine("fresh")).toContain("Generate password");
  });
});

describe("card #613 3b: the import form wires it", () => {
  it("the choice is shown only for a checked file with sign-in details, inside the form", () => {
    const s = view();
    expect(s).toMatch(/import \{[^}]*SignInsChoice[^}]*\} from "@\/app\/admin\/company-import-signins"/);
    expect(s).toMatch(/companyChecked\?\.signInDetails && <SignInsChoice \/>/);
    const form = s.slice(s.indexOf("data-import-company-form"), s.indexOf("</form>", s.indexOf("data-import-company-form")));
    expect(form).toContain("<SignInsChoice />");
  });

  it("the check and the result both list who keeps this server's password; the result's line follows the choice", () => {
    const s = view();
    expect(s).toContain("<KeptHereList people={companyChecked.keptHere} />");
    expect(s).toContain("<KeptHereList people={companyImported.keptHere ?? []} />");
    expect(s).toContain("reAddedLine(companyImported.signIns)");
    expect(s).not.toContain("These people had no login here and were added from the file, with the password and two-factor sign-in they had there:");
  });
});
