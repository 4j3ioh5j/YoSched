import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createServerPendingKey } from "@/lib/backup/server-auto";
import { refusal } from "@/app/api/backup/http";

// Card #753 slice A: make a new key for the server's automatic backups. The key file is sent once, here,
// and never kept on the server; the key waits until a server administrator checks it (../verify).
async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = (await req.json().catch(() => null)) as { passphrase?: unknown } | null;
  const passphrase = typeof body?.passphrase === "string" ? body.passphrase : "";
  try {
    const { keyFile, fileName } = await createServerPendingKey(r.actor, passphrase);
    return new Response(new Uint8Array(keyFile), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${fileName}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
