import { scheduled } from "@/data/site";
import { calendarFile } from "@/lib/calendar";

// "Add to calendar": one file per scheduled event, at /calendar/<event id>.ics. They
// are made when the site is built, and any other address here is not found.
export const dynamicParams = false;
export function generateStaticParams() {
  return scheduled.map((event) => ({ file: event.id + ".ics" }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const event = scheduled.find((item) => item.id + ".ics" === file);
  if (!event) return new Response("Not found", { status: 404 });
  return new Response(calendarFile(event, new Date()), {
    headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": `attachment; filename="${file}"` },
  });
}
