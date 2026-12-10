// Append-only, hash-chained execution events + in-process pub/sub for live streaming (SSE).
import { EventEmitter } from "node:events";
import { desc, eq, asc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { events } from "../../db/schema.js";
import { redactDeep, log } from "./util.js";
import { GENESIS, computeHash, verifyChain } from "./chain.js";

const g = globalThis;
if (!g.__aegis) g.__aegis = { bus: new EventEmitter(), queues: new Map(), running: new Map() };
g.__aegis.bus.setMaxListeners(200);
export const aegisState = () => g.__aegis;

export function subscribe(executionId, fn) {
  const bus = g.__aegis.bus;
  bus.on(executionId, fn);
  return () => bus.off(executionId, fn);
}

/** Record an event. Serialized per execution so the chain stays linear. */
export function emit(executionId, type, payload = {}) {
  const st = g.__aegis;
  const prev = st.queues.get(executionId) || Promise.resolve();
  const p = prev
    .catch(() => {})
    .then(async () => {
      const last = await db.select({ seq: events.seq, hash: events.hash }).from(events).where(eq(events.executionId, executionId)).orderBy(desc(events.seq)).limit(1);
      const seq = (last[0]?.seq ?? 0) + 1;
      const prevHash = last[0]?.hash ?? GENESIS;
      const ts = new Date();
      // Hash exactly what PostgreSQL will store: JSON drops undefined keys and functions, turns NaN into null, etc.
      // Normalising first guarantees that a stored record always re-verifies against its own hash.
      const clean = JSON.parse(JSON.stringify(redactDeep(payload ?? {})));
      const row = { executionId, seq, traceId: `trace_${executionId.replace(/^exec_/, "")}`, type, payload: clean, prevHash, ts };
      const hash = computeHash(prevHash, row);
      await db.insert(events).values({ ...row, hash });
      const evt = { seq, type, payload: clean, ts: ts.toISOString(), hash };
      st.bus.emit(executionId, evt);
      log("info", type, { executionId, seq, ...(clean.tool ? { tool: clean.tool } : {}), ...(clean.status ? { status: clean.status } : {}) });
      return evt;
    });
  st.queues.set(executionId, p.catch(() => {}));
  return p;
}

export async function listEvents(executionId, afterSeq = 0) {
  const rows = await db.select().from(events).where(eq(events.executionId, executionId)).orderBy(asc(events.seq));
  return rows.filter((r) => r.seq > afterSeq).map((r) => ({ seq: r.seq, type: r.type, payload: r.payload, ts: r.ts.toISOString(), hash: r.hash }));
}

export async function chainStatus(executionId) {
  const rows = await db.select().from(events).where(eq(events.executionId, executionId)).orderBy(asc(events.seq));
  return verifyChain(rows);
}

export async function rawChain(executionId) {
  const rows = await db.select().from(events).where(eq(events.executionId, executionId)).orderBy(asc(events.seq));
  return rows.map((r) => ({ seq: r.seq, traceId: r.traceId, type: r.type, payload: r.payload, ts: r.ts.toISOString(), prevHash: r.prevHash, hash: r.hash }));
}
