// Card #613 slice 3b: the parts of "Import a company" (Move a company in) that are about sign-ins: the one choice,
// shown when the file carries everyone's sign-in details, and the list of people who keep this server's password.

export type SignIns = "carry" | "fresh";
export type Person = { email: string; name: string };

/** The choice for people with no login here. The form posts it as `signIns`; "carry" is the default (and what an
 *  older tab, which sends nothing, gets). */
export function SignInsChoice() {
  return (
    <fieldset className="space-y-1 text-sm" data-import-company-signins="">
      <legend className="text-slate-300">People with no login here, when you give access:</legend>
      <label className="flex items-start gap-2">
        <input type="radio" name="signIns" value="carry" defaultChecked />
        <span><span className="font-semibold">Carry their sign-ins</span>: each one signs in here with the password and two-factor sign-in they had there.</span>
      </label>
      <label className="flex items-start gap-2">
        <input type="radio" name="signIns" value="fresh" />
        <span><span className="font-semibold">Start fresh</span>: each one is added with no password and two-factor sign-in off. Give each one a password on the Users
          page of one of the company&apos;s schedules (Edit, then Generate password); they choose their own when they first sign in.</span>
      </label>
    </fieldset>
  );
}

/** People whose email already signs in here (matched exactly, as sign-in matches): nothing of theirs changes. */
export function KeptHereList({ people }: { people: Person[] }) {
  if (people.length === 0) return null;
  return (
    <div data-company-kept-here="">
      <p>These people already sign in on this server. They keep this server&apos;s password; tell them.</p>
      <ul className="list-disc pl-5">
        {people.map((p) => <li key={p.email}>{p.name} <span className="text-slate-500">{p.email}</span></li>)}
      </ul>
    </div>
  );
}

/** What the result says about the people re-added, by the choice the import used. */
export function reAddedLine(signIns: SignIns | undefined): string {
  return signIns === "fresh"
    ? "These people had no login here and were added with no password and two-factor sign-in off. Give each one a password on the Users page of one of the company's schedules (Edit, then Generate password); they choose their own when they first sign in:"
    : "These people had no login here and were added from the file, with the password and two-factor sign-in they had there:";
}
