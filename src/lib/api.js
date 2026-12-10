import { recoverOrphans } from "@/lib/harness/orchestrator.js";
import { ensureInlineWorker } from "@/lib/harness/worker.js";

export const json = (data, status = 200) => Response.json(data, { status });
export const bad = (message, status = 400) => Response.json({ error: message }, { status });

let booted = false;
/**
 * Called by API routes. Starts the in-process worker when AEGIS_INLINE_WORKER=1 (local single-process mode) and
 * re-queues orphaned executions once. Executions are always driven by a worker via the queue, never by the request.
 */
export async function boot() {
  try {
    ensureInlineWorker();
    if (!booted) {
      booted = true;
      await recoverOrphans();
    }
  } catch (e) {
    console.error("boot failed", e);
  }
}
