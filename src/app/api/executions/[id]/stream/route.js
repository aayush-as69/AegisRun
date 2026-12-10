import { subscribe, listEvents } from "@/lib/harness/events.js";
import { guardExecution, denied } from "@/lib/api.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "read", id);
  if (denied(g)) return g;
  const url = new URL(req.url);
  let last = Number(url.searchParams.get("after") || req.headers.get("last-event-id") || 0);
  const enc = new TextEncoder();
  let unsub = null;
  let hb = null;
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(hb);
        if (unsub) unsub();
        try {
          controller.close();
        } catch {}
      };
      const send = (e) => {
        if (closed || e.seq <= last) return;
        last = e.seq;
        controller.enqueue(enc.encode(`id: ${e.seq}\nevent: message\ndata: ${JSON.stringify(e)}\n\n`));
        if (e.type === "execution.finished") setTimeout(close, 50);
      };
      const buffer = [];
      let replaying = true;
      unsub = subscribe(id, (e) => (replaying ? buffer.push(e) : send(e)));
      const past = await listEvents(id, last);
      for (const e of past) send(e);
      replaying = false;
      for (const e of buffer) send(e);
      hb = setInterval(() => {
        if (!closed) controller.enqueue(enc.encode(": hb\n\n"));
      }, 15000);
      req.signal.addEventListener("abort", close);
    },
    cancel() {
      closed = true;
      clearInterval(hb);
      if (unsub) unsub();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
}
