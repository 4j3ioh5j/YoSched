import type { ThisServer } from "@/lib/directory/server-overview";
import { ADMIN_PATH } from "../admin-path";
import { ALL_SERVERS_HREF } from "../list-rows";
import { Crumbs } from "../parts";
import { ServerAdmins } from "./server-admins";

// Card #613: the top of this server's page: its name as the title, its address, id and counts, and its
// server administrators (card #802: with Add and Remove).

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function ServerHeader({ server, address, companies, schedules, me }: { server: ThisServer; address: string | null; companies: number; schedules: number; me: string }) {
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
      <ServerAdmins admins={server.admins} me={me} />
    </header>
  );
}
