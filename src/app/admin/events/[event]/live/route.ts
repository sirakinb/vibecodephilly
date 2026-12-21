import { currentSession } from "@/lib/admin/auth";
import { eventPulse, loadEvent, type Refusal } from "@/lib/admin/portal";

// What a staff screen asks every few seconds. With `?v=<version>` it answers with the
// event's counter alone (one cheap lookup) unless something has changed since that
// version, in which case the fresh guest list comes back too.
const send = (status: number, body: object) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (reason: Refusal) => send(reason === "login" ? 401 : reason === "unavailable" ? 503 : 404, { ok: false, reason });

export async function GET(request: Request, { params }: { params: Promise<{ event: string }> }) {
  const session = await currentSession();
  if (!session) return refuse("login");
  const { event } = await params;

  const known = new URL(request.url).searchParams.get("v");
  if (known !== null) {
    const pulse = await eventPulse(session, event);
    if (!pulse.ok) return refuse(pulse.reason);
    if (String(pulse.data.version) === known) return send(200, { ok: true, version: pulse.data.version });
  }
  const loaded = await loadEvent(session, event);
  if (!loaded.ok) return refuse(loaded.reason);
  const { event: details, version, counts, guests, walkIns } = loaded.data;
  return send(200, { ok: true, version, snapshot: { event: details, version, counts, guests, walkIns } });
}
