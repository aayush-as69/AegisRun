#!/usr/bin/env node
// Browser end-to-end tests: `npm run test:e2e` (after `npm run build`).
// Starts `next start` on a free port and an `aegisrun worker` process against TEST_DATABASE_URL (else DATABASE_URL), runs tests/e2e/*.e2e.mjs with
// Playwright's Chromium, then stops the server. Exits 0 only if every test passed; prints why when it cannot run.
import "dotenv/config";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { migrate } from "./migrate.mjs";

const root = path.resolve(import.meta.dirname, "..");
const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

/** Why the suite cannot run here, or null. Shared with run-tests.mjs so a skip is always reported with a reason. */
export async function e2eBlocker() {
  if (!url) return "set TEST_DATABASE_URL or DATABASE_URL";
  if (!fs.existsSync(path.join(root, ".next", "BUILD_ID"))) return "no production build (run `npm run build` first)";
  try {
    const { chromium } = await import("playwright");
    const b = await chromium.launch();
    await b.close();
  } catch (e) {
    return `Chromium unavailable (${String(e.message).split("\n")[0]}); run \`npx playwright install chromium\``;
  }
  return null;
}

const freePort = () =>
  new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on("error", rej);
  });

export async function runE2E({ quiet = false } = {}) {
  const blocker = await e2eBlocker();
  if (blocker) return { skipped: blocker };
  await migrate({ url, log: () => {} });
  const port = await freePort();
  const env = { ...process.env, DATABASE_URL: url, PORT: String(port), AEGIS_QUIET: "1", NODE_ENV: "production" };
  const server = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  // Production layout: the web server never runs executions; a separate worker process does.
  const worker = spawn(process.execPath, [path.join(root, "bin/aegisrun.js"), "worker"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const p of [server, worker]) {
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
  }
  const base = `http://127.0.0.1:${port}`;
  try {
    const t0 = Date.now();
    for (;;) {
      if (server.exitCode !== null) throw new Error(`server exited early:\n${log.slice(-2000)}`);
      const ok = await fetch(`${base}/login`).then((r) => r.ok, () => false);
      if (ok) break;
      if (Date.now() - t0 > 60_000) throw new Error(`server did not start within 60 s:\n${log.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const files = fs.readdirSync(path.join(root, "tests/e2e")).filter((f) => f.endsWith(".e2e.mjs")).map((f) => path.join("tests/e2e", f));
    const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { cwd: root, env: { ...env, E2E_BASE_URL: base }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const out = (r.stdout || "") + (r.stderr || "");
    if (!quiet) process.stdout.write(out);
    return { out, code: r.status };
  } finally {
    server.kill("SIGTERM");
    worker.kill("SIGTERM");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await runE2E();
  if (r.skipped) {
    console.log(`e2e: SKIPPED (${r.skipped})`);
    process.exit(process.env.CI ? 1 : 0);
  }
  process.exit(r.code ?? 1);
}
