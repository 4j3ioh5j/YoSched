// Card #613 slice 3c: /go for a person whose only schedules here belong to a company switched to another server:
// where each one went, with a link (it opens the company's schedules there; they sign in there).
export function MovedNotice({ movedTo }: { movedTo: { toName: string; href: string }[] }) {
  return (
    <main className="max-w-xl mx-auto mt-16 px-6 text-slate-300 space-y-3" data-company-moved="">
      {movedTo.map((m) => (
        <div key={m.href} className="space-y-1">
          <h1 className="text-xl font-semibold text-slate-100">Your company moved to {m.toName}</h1>
          <p>Its schedules are now on another server. Sign in there: <a href={m.href} className="text-sky-400 hover:underline">{m.href}</a></p>
        </div>
      ))}
    </main>
  );
}
