import { bootRecovery } from "@/lib/harness/orchestrator.js";

export const json = (data, status = 200) => Response.json(data, { status });
export const bad = (message, status = 400) => Response.json({ error: message }, { status });

export async function boot() {
  try {
    await bootRecovery();
  } catch (e) {
    console.error("boot recovery failed", e);
  }
}
