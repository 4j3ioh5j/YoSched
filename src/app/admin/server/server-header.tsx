import type { ThisServer } from "@/lib/directory/server-overview";
import { ADMIN_PATH } from "../admin-path";
import { ALL_SERVERS_HREF } from "../list-rows";
import { Crumbs } from "../parts";

// Card #613: the top of this server's page: its name as the title, its address, id and counts, and its
// server administrators.

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function ServerHeader({ server, address, companies, schedules }: { server: ThisServer; address: string | null; companies: number; schedules: number }) {
  return (
    <header data-server-header="">
      <Crumbs items={[{ label: "Admin", href: ADMIN_PATH }, { label: "Servers", href: ALL_SERVERS_HREF }, { label: server.name }]} />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-slate-100">{server.name}</h1>
        <span className="rounded-full border border-sky-700 px-2.5 py-0.5 text-xs font-semibold text-sky-300">This server</span>
      </div>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-slate-400">Address</dt><dd className="text-slate-200">{address ?? "address not set"}</dd>
        <dt className="text-slate-400">Server id</dt><dd className="font-mono text-slate-300">{server.id}</dd>
        <dt className="text-slate-400">Holds</dt><dd className="text-slate-200">{count(companies, "company", "companies")} · {count(schedules, "schedule", "schedules")}</dd>
      </dl>
      <h2 className="mt-6 mb-2 text-lg font-semibold text-slate-100">Server administrators</h2>
      <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700 text-sm" data-server-admins="">
        {server.admins.map((a) => (
          <li key={a.id} className="px-4 py-2">
            <span className="text-slate-100">{a.name}</span>
            {a.email && <span className="ml-2 text-slate-400">{a.email}</span>}
          </li>
        ))}
      </ul>
    </header>
  );
}
