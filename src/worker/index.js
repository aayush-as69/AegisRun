#!/usr/bin/env node
// Standalone execution worker. Run one or more of these next to the web/API server:
//   DATABASE_URL=... node src/worker/index.js
// Health: GET http://127.0.0.1:$AEGIS_WORKER_HEALTH_PORT/healthz (liveness) and /readyz (DB + sandbox ready).
import "dotenv/config";
import http from "node:http";
import { createWorker } from "../lib/harness/worker.js";
import { pool } from "../db/index.js";
import { detectBackend } from "../lib/harness/sandbox.js";
import { log } from "../lib/harness/util.js";

const worker = createWorker().start();

const port = Number(process.env.AEGIS_WORKER_HEALTH_PORT || 0);
let server = null;
if (port) {
  server = http
    .createServer(async (req, res) => {
      if (req.url === "/healthz") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, worker: worker.id, running: worker.running.size, stats: worker.stats }));
      if (req.url === "/readyz") {
        let dbOk = false;
        try {
          await pool.query("select 1");
          dbOk = true;
        } catch {}
        const sb = detectBackend();
        const ready = dbOk && sb.ready;
        return res.writeHead(ready ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ready, db: dbOk, sandbox: { ready: sb.ready, secure: sb.secure, backend: sb.backend, reasons: sb.reasons } }));
      }
      res.writeHead(404).end();
    })
    .listen(port, "127.0.0.1");
}

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "worker.signal", { signal: sig });
  await worker.stop({ graceMs: Number(process.env.AEGIS_WORKER_GRACE_MS || 10_000) });
  server?.close();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
