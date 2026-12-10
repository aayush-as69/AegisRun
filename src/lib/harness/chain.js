// Pure hash-chain helpers (no DB) so they can be unit-tested for tamper detection.
import { sha256, canonical } from "./util.js";

export const GENESIS = "0".repeat(64);

export function computeHash(prevHash, e) {
  return sha256(prevHash + canonical({ executionId: e.executionId, seq: e.seq, traceId: e.traceId, type: e.type, payload: e.payload, ts: new Date(e.ts).toISOString() }));
}

/** Verify an ordered list of event rows. Returns { valid, count, brokenAt, reason }. */
export function verifyChain(rows) {
  let prev = GENESIS;
  let expectedSeq = 1;
  for (const r of rows) {
    if (r.seq !== expectedSeq) return { valid: false, count: rows.length, brokenAt: r.seq, reason: `sequence gap: expected ${expectedSeq}, found ${r.seq}` };
    if (r.prevHash !== prev) return { valid: false, count: rows.length, brokenAt: r.seq, reason: "prevHash does not match the previous record" };
    if (computeHash(prev, r) !== r.hash) return { valid: false, count: rows.length, brokenAt: r.seq, reason: "record content does not match its hash (modified)" };
    prev = r.hash;
    expectedSeq++;
  }
  return { valid: true, count: rows.length, brokenAt: null, reason: null };
}
