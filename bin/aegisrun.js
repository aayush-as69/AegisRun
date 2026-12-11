#!/usr/bin/env node
// AegisRun CLI. Uses the same engine as the web server and the SDK (src/sdk/index.js, local transport).
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";

const HELP = `aegisrun <command> [options]

  init                         write aegisrun.yaml in the current directory
  run [--config f] [--task t] [--workspace dir|id] [--provider p] [--policy p] [--detach] [--yes]
                               create an execution, run it on an in-process worker and wait for the verdict
                               (--detach: only enqueue; a separate worker runs it)
  plan [--task t] [--workspace dir|id] [--provider p]
                               classify and plan without executing anything
  status [id]                  one execution, or the 20 most recent
  logs <id> [--follow]         event timeline (from the hash-chained log)
  inspect <id>                 transitions with reasons, acceptance verdict, latest verification round
  pause <id> | resume <id> | cancel <id>
  diff <id> [--stat] [--file f]   what the execution changed relative to the original import
  patch <id> [--out f]         binary-safe patch of the change
  apply <id> [--branch name|auto] [--commit] [--message m]
                               apply a COMPLETED execution's change to the directory it was imported from
                               (conflict-checked; --branch auto creates aegisrun/<id> in your repo; never pushes)
  pr <id> [--json]             pull-request title and body from the recorded evidence
  tools [--json]               every tool's manifest: version, source, risk, side effect, idempotency
  mcp [--health]               registered MCP servers, their exposed and withheld tools, health
  checkpoints <id>             checkpoints with their workspace snapshots
  rollback <id> [checkpointId] restore a PAUSED execution to a checkpoint (default: latest); resume continues from it
  fork <id> [checkpointId] [--provider p] [--wait]
                               new execution continuing from a checkpoint; --wait runs it on an in-process worker
  approve <approvalId> [--reject] [--note n]
  approvals [id]               pending approvals
  verify <id>                  re-run verification on the execution's workspace now (read-only check)
  replay <id> [--compare id2]  replay the RECORDED events (deterministic; no model is called)
  export <id> [--format json|jsonl] [--out file]
  bench run --provider p [--model m] [--modes a,b] [--trials n] [--scenarios a,b]
                               run a benchmark batch (modes: standalone, agent, harness,
                               harness-no-verification, harness-no-recovery); prints the report
  bench list                   recorded batches
  bench report <batchId> [--format md|json] [--out file]
                               reproducible report; json includes every raw run row
  worker                       run a worker until Ctrl-C
  migrate [--check]            apply database migrations
  token create --name n --role viewer|operator|approver|admin [--workspaces a,b] [--days n]
  token list | token revoke <id>

Common: --json for machine-readable output. Exit code 0 only when a run ends COMPLETED.`;

const { values: opt, positionals: pos } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" }, task: { type: "string" }, workspace: { type: "string" }, provider: { type: "string" }, model: { type: "string" },
    policy: { type: "string" }, detach: { type: "boolean" }, yes: { type: "boolean" }, follow: { type: "boolean" }, reject: { type: "boolean" },
    note: { type: "string" }, compare: { type: "string" }, format: { type: "string" }, out: { type: "string" }, repeats: { type: "string" }, trials: { type: "string" }, modes: { type: "string" }, scenarios: { type: "string" },
    check: { type: "boolean" }, name: { type: "string" }, role: { type: "string" }, workspaces: { type: "string" }, days: { type: "string" },
    json: { type: "boolean" }, wait: { type: "boolean" }, stat: { type: "boolean" }, file: { type: "string" },
    branch: { type: "string" }, health: { type: "boolean" }, commit: { type: "boolean" }, message: { type: "string" }, help: { type: "boolean", short: "h" },
  },
});

const out = (x) => console.log(opt.json ? JSON.stringify(x, null, 2) : x);
const die = (msg, code = 2) => {
  console.error(`aegisrun: ${msg}`);
  process.exit(code);
};
process.env.AEGIS_QUIET ??= "1";

async function sdk(provider) {
  const { AegisRun } = await import("../src/sdk/index.js");
  return new AegisRun({ provider });
}

function line(e) {
  const p = e.payload || {};
  const bits = [p.status && `→ ${p.status}`, p.reason, p.tool, p.title, p.type && p.validator && `${p.type}: ${p.passed ? "pass" : "FAIL"}`, p.errorClass, p.summary].filter(Boolean);
  return `${String(e.seq).padStart(4)}  ${new Date(e.ts).toISOString().slice(11, 19)}  ${e.type.padEnd(26)} ${bits.join(" · ").slice(0, 140)}`;
}

async function cmd() {
  const [c, a1, a2] = pos;
  if (!c || opt.help) return console.log(HELP);

  if (c === "init") {
    const { TEMPLATE } = await import("../src/sdk/config.js");
    if (fs.existsSync("aegisrun.yaml")) die("aegisrun.yaml already exists");
    fs.writeFileSync("aegisrun.yaml", TEMPLATE);
    return console.log("wrote aegisrun.yaml");
  }

  if (c === "migrate") {
    const { migrate } = await import("../scripts/migrate.mjs");
    const r = await migrate({ check: opt.check });
    if (opt.check && r.pending.length) process.exit(1);
    return;
  }

  if (c === "token") {
    const auth = await import("../src/lib/harness/auth.js");
    const { pool } = await import("../src/db/index.js");
    try {
      if (a1 === "create") {
        if (!opt.name || !opt.role) die("token create needs --name and --role");
        const t = await auth.createToken({ name: opt.name, role: opt.role, workspaces: opt.workspaces ? opt.workspaces.split(",").map((s) => s.trim()) : ["*"], expiresInDays: opt.days ? Number(opt.days) : null });
        if (opt.json) return out(t);
        console.log(`created ${t.id} (${t.role}, workspaces: ${t.workspaces.join(",")})\n\n  ${t.token}\n\nStore it now: it is not stored and cannot be shown again.`);
      } else if (a1 === "list") out(opt.json ? await auth.listTokens() : (await auth.listTokens()).map((t) => `${t.id}  ${t.role.padEnd(9)} ${t.name}  ${t.revokedAt ? "REVOKED" : t.expiresAt ? `expires ${new Date(t.expiresAt).toISOString().slice(0, 10)}` : ""}`).join("\n") || "(no tokens)");
      else if (a1 === "revoke") out((await auth.revokeToken(a2)) ? `revoked ${a2}` : `no active token ${a2}`);
      else die("token create | list | revoke <id>");
    } finally {
      await pool.end();
    }
    return;
  }

  if (c === "worker") {
    const { createWorker } = await import("../src/lib/harness/worker.js");
    const w = createWorker().start();
    console.log(`worker ${w.id} running; Ctrl-C to stop (unfinished jobs are released to the queue)`);
    const stop = async () => {
      await w.stop();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return new Promise(() => {});
  }

  if (c === "run" || c === "plan") {
    const { loadConfig, findConfig } = await import("../src/sdk/config.js");
    const file = opt.config || findConfig();
    const cfg = file ? loadConfig(file) : {};
    const r = { ...cfg, task: opt.task || cfg.task, workspace: opt.workspace ? path.resolve(opt.workspace) : cfg.workspace, provider: opt.provider || cfg.provider, model: opt.model || cfg.model, policy: opt.policy || cfg.policy };
    if (r.workspace && !fs.existsSync(r.workspace) && !opt.workspace) r.workspace = cfg.workspace;
    if (opt.workspace && !fs.existsSync(path.resolve(opt.workspace))) r.workspace = opt.workspace; // registered workspace id
    if (!r.task) die("no task: pass --task or set task in aegisrun.yaml");
    if (!r.workspace) die("no workspace: pass --workspace or set workspace in aegisrun.yaml");
    if (!r.provider) die("no provider: pass --provider (use 'mock' explicitly for the simulated provider)");
    const h = await sdk(r.provider);
    try {
      if (c === "plan") {
        const p = await h.plan(r);
        if (opt.json) return out(p);
        console.log(`classification: ${p.classification.type}, risk ${p.classification.risk}${p.simulated ? "   [simulated provider]" : ""}\nplan source: ${p.source}`);
        p.steps.forEach((s, i) => console.log(`  ${String(i).padStart(2)}. [${s.kind}] ${s.title}${s.dependsOn.length ? `  (after ${s.dependsOn.join(", ")})` : ""}`));
        console.log(`critical path: ${p.dag.criticalPath.join(" → ")}${p.dag.ok ? "" : `\nINVALID: ${p.dag.errors.join("; ")}`}`);
        if (p.errors.length) console.log(`notes: ${p.errors.join("; ")}`);
        return;
      }
      // Check --yes first: merely touching process.stdin on a pipe opens a handle that keeps the process alive.
      const rl = !opt.yes && process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
      const onApproval = rl
        ? async (a) => {
            console.log(`\n── approval required (${a.risk}) ──\n  ${a.command || a.tool}\n  files: ${(a.files || []).join(", ") || "-"}\n  why: ${a.reason}\n  effect: ${a.consequences}\n  hash: ${a.actionHash}`);
            const ans = (await rl.question("  approve? [y/N/note…] ")).trim();
            return /^y(es)?$/i.test(ans) ? "approve" : { decision: "reject", note: ans && !/^n(o)?$/i.test(ans) ? ans : "rejected at the CLI" };
          }
        : null;
      if (!rl && !opt.detach) console.error("non-interactive: approvals will wait for `aegisrun approve <id>` from another shell (or time out and be rejected)");
      const res = await h.run({ ...r, wait: !opt.detach, onApproval, onEvent: opt.json ? null : (e) => console.log(line(e)) });
      rl?.close();
      if (opt.detach) return out(opt.json ? res : `queued ${res.id}; start a worker with \`aegisrun worker\``);
      if (opt.json) out(res);
      else {
        console.log(`\n${res.status}${res.error ? `: ${res.error}` : ""}\nexecution ${res.id}  retries ${res.retries}  tokens ${res.tokens.in + res.tokens.out}`);
        if (res.acceptance) console.log(`acceptance gate: ${res.acceptance.passed ? "PASSED" : "FAILED"} ${(res.acceptance.round || []).map((v) => `${v.type}:${v.passed ? "ok" : "fail"}`).join(" ")}`);
      }
      process.exitCode = res.status === "COMPLETED" ? 0 : 1;
    } finally {
      await h.close();
    }
    return;
  }

  const h = await sdk();
  try {
    switch (c) {
      case "status": {
        if (!a1) {
          const rows = await h.list();
          return out(opt.json ? rows : rows.map((x) => `${x.id}  ${x.status.padEnd(20)} ${x.workspace.padEnd(20)} ${x.task.slice(0, 60)}`).join("\n") || "(no executions)");
        }
        const r = await h.result(a1);
        return out(opt.json ? r : `${r.id}  ${r.status}${r.error ? `\n  ${r.error}` : ""}\n  ${r.workspace} · ${r.provider}/${r.model} · retries ${r.retries} · tokens ${r.tokens.in + r.tokens.out}`);
      }
      case "logs": {
        if (!a1) die("logs <id>");
        let after = 0;
        for (;;) {
          const evs = await h.events(a1, { after });
          for (const e of evs) {
            if (!opt.json) console.log(line(e));
            else console.log(JSON.stringify(e));
            after = e.seq;
          }
          const st = (await h.status(a1)).status;
          if (!opt.follow || ["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"].includes(st)) return;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      case "inspect": {
        if (!a1) die("inspect <id>");
        const r = await h.result(a1);
        if (opt.json) return out(r);
        console.log(`${r.id}  ${r.status}${r.error ? `  (${r.error})` : ""}\n\ntransitions:`);
        for (const t of r.transitions) console.log(`  ${new Date(t.at).toISOString().slice(11, 19)}  ${t.from.padEnd(20)} → ${t.to.padEnd(20)} [${t.actor}] ${t.reason}`);
        if (r.acceptance) console.log(`\nacceptance gate: ${r.acceptance.passed ? "PASSED" : "FAILED"}${r.acceptance.reasons?.length ? `\n  ${r.acceptance.reasons.join("\n  ")}` : ""}\n  ${(r.acceptance.round || []).map((v) => `${v.type}=${v.passed ? "pass" : "FAIL"}(exit ${v.exitCode})`).join("  ")}`);
        return;
      }
      case "pause":
      case "resume":
      case "cancel":
        if (!a1) die(`${c} <id>`);
        return out((await h[c](a1)) ? `${c} accepted for ${a1}` : `${c} not possible in the current state`);
      case "diff": {
        if (!a1) die("diff <id> [--stat] [--file f]");
        if (opt.stat || opt.json) {
          const files = await h.changes(a1);
          return out(opt.json ? files : files.map((f) => `${f.status}  ${f.binary ? "binary" : `+${f.additions} -${f.deletions}`.padEnd(10)}  ${f.from ? `${f.from} -> ` : ""}${f.path}`).join("\n") || "(no changes)");
        }
        return process.stdout.write((await h.patch(a1, opt.file || null)) || "(no changes)\n");
      }
      case "patch": {
        if (!a1) die("patch <id> [--out f]");
        const p = await h.patch(a1);
        if (opt.out) {
          fs.writeFileSync(opt.out, p);
          return console.error(`wrote ${opt.out}`);
        }
        return process.stdout.write(p);
      }
      case "apply": {
        if (!a1) die("apply <id> [--branch name|auto] [--commit] [--message m]");
        const branchArg = opt.branch ? (opt.branch === "auto" ? true : opt.branch) : null;
        const r = await h.apply(a1, { branch: branchArg, commit: opt.commit, message: opt.message || null });
        return out(opt.json ? r : r.applied ? `applied ${r.files.length} file(s) to ${r.source}${r.branch ? ` on branch ${r.branch}` : ""}${r.commit ? ` (commit ${r.commit.slice(0, 10)})` : ""}. Nothing was pushed.` : r.note);
      }
      case "pr": {
        if (!a1) die("pr <id>");
        const pr = await h.prBody(a1);
        return out(opt.json ? pr : `${pr.title}\n\n${pr.body}`);
      }
      case "tools": {
        const r = await h.tools();
        if (opt.json) return out(r.tools);
        console.log("name".padEnd(34) + "version  source   risk      side effect  idempotent");
        for (const t of r.tools) console.log(`${t.name.padEnd(34)}${t.version.padEnd(9)}${t.source.padEnd(9)}${t.risk.padEnd(10)}${t.sideEffect.padEnd(13)}${t.idempotent ? "yes" : "NO"}`);
        if (r.plugins?.errors?.length) console.log(`\nplugin errors:\n  ${r.plugins.errors.map((e) => `${e.file}: ${e.error}`).join("\n  ")}`);
        return;
      }
      case "mcp": {
        const r = await h.tools({ health: opt.health });
        if (!r.mcp) return out(opt.json ? null : "no MCP servers registered (set AEGIS_MCP_CONFIG)");
        if (opt.json) return out(r.mcp);
        for (const s of r.mcp.servers) {
          console.log(`${s.name}  ${s.state}  isolation=${s.isolation}${s.network ? " network" : ""}  env=[${s.envKeys.join(",")}]${s.lastError ? `  error: ${s.lastError}` : ""}`);
          console.log(`  exposed:  ${s.tools.join(", ") || "-"}\n  withheld: ${s.notAllowed.join(", ") || "-"}${s.missing.length ? `\n  missing:  ${s.missing.join(", ")}` : ""}`);
          if (r.mcp.health?.[s.name]) console.log(`  health:   ${JSON.stringify(r.mcp.health[s.name])}`);
        }
        return;
      }
      case "checkpoints": {
        if (!a1) die("checkpoints <id>");
        const cks = await h.checkpoints(a1);
        return out(opt.json ? cks : cks.map((c) => `${c.id}  ${c.kind.padEnd(10)} next step ${String(c.nextStep ?? "-").padEnd(3)} ${c.workspaceRef ? c.workspaceRef.slice(0, 12) : "(no snapshot)"}  ${new Date(c.createdAt).toISOString()}`).join("\n") || "(no checkpoints)");
      }
      case "rollback": {
        if (!a1) die("rollback <id> [checkpointId]");
        const r = await h.rollback(a1, a2);
        return out(opt.json ? r : `restored ${a1} to checkpoint ${r.checkpointId}: ${r.restored} files, ${r.removed} removed; resume continues at step ${r.nextStep}`);
      }
      case "fork": {
        if (!a1) die("fork <id> [checkpointId] [--provider p] [--wait]");
        const f = await h.fork(a1, { checkpointId: a2, provider: opt.provider, model: opt.model });
        if (!opt.wait) return out(opt.json ? f : `forked ${f.from} at ${f.checkpoint} -> ${f.id} (continues at step ${f.nextStep}); queued`);
        await h.startWorker();
        const r = await h.waitLocal(f.id);
        out(opt.json ? r : `${f.id}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
        process.exitCode = r.status === "COMPLETED" ? 0 : 1;
        return;
      }
      case "approvals": {
        const list = await h.pendingApprovals(a1);
        return out(opt.json ? list : list.map((a) => `${a.id}  ${a.risk.padEnd(8)} ${a.executionId}  ${a.command || a.tool}`).join("\n") || "(no pending approvals)");
      }
      case "approve":
        if (!a1) die("approve <approvalId> [--reject] [--note n]");
        return out(`${await h.decide(a1, opt.reject ? "reject" : "approve", opt.note || "")}`);
      case "verify": {
        if (!a1) die("verify <id>");
        const rs = await h.verify(a1);
        if (opt.json) return out(rs);
        for (const v of rs) console.log(`${v.passed ? "pass" : "FAIL"}  ${v.type.padEnd(20)} exit ${v.exitCode}  ${v.validator}`);
        process.exitCode = rs.length && rs.every((v) => v.passed) ? 0 : 1;
        return;
      }
      case "replay": {
        if (!a1) die("replay <id> [--compare id2]");
        console.log("deterministic replay of RECORDED events (no model or tool is invoked; a fresh run may differ)\n");
        const a = await h.events(a1);
        if (!opt.compare) {
          for (const e of a) console.log(line(e));
          return;
        }
        const b = await h.events(opt.compare);
        const pathOf = (evs) => evs.filter((e) => e.type === "state.changed").map((e) => e.payload.to);
        const verOf = (evs) => evs.filter((e) => e.type === "verification.finished" && !e.payload.baseline).map((e) => `${e.payload.type}:${e.payload.passed ? "ok" : "fail"}`);
        console.log(`states  ${a1}: ${pathOf(a).join(" > ")}\nstates  ${opt.compare}: ${pathOf(b).join(" > ")}\n`);
        console.log(`checks  ${a1}: ${verOf(a).join(" ")}\nchecks  ${opt.compare}: ${verOf(b).join(" ")}`);
        console.log(`\ntool calls: ${a.filter((e) => e.type === "tool.started").length} vs ${b.filter((e) => e.type === "tool.started").length}; events: ${a.length} vs ${b.length}`);
        return;
      }
      case "export": {
        if (!a1) die("export <id> [--format json|jsonl] [--out file]");
        const fmt = opt.format || (opt.out?.endsWith(".jsonl") ? "jsonl" : "json");
        if (!["json", "jsonl"].includes(fmt)) die("--format must be json or jsonl");
        const data = await h.exportAudit(a1, { format: fmt });
        if (opt.out) {
          fs.writeFileSync(opt.out, data);
          console.error(`wrote ${opt.out}`);
        } else process.stdout.write(data);
        return;
      }
      case "bench":
      case "benchmark": {
        const b = await import("../src/lib/harness/benchmark.js");
        const st = await import("../src/lib/harness/bench-stats.js");
        const { SCENARIOS } = await import("../src/lib/harness/fixtures.js");
        const sub = c === "benchmark" ? "run" : pos[1];
        const report = async (batchId) => {
          const loaded = await b.loadBatch(batchId);
          if (!loaded) die(`batch '${batchId}' not found`);
          const fmt = opt.format || (opt.json ? "json" : "md");
          if (!["md", "json"].includes(fmt)) die("--format must be md or json");
          const data = fmt === "json" ? JSON.stringify(st.reportJson(loaded.batch, loaded.runs, Object.values(SCENARIOS)), null, 2) + "\n" : st.reportMarkdown(loaded.batch, loaded.runs, Object.values(SCENARIOS));
          if (opt.out) {
            fs.writeFileSync(opt.out, data);
            console.error(`wrote ${opt.out}`);
          } else process.stdout.write(data);
        };
        if (sub === "run") {
          if (!opt.provider) die("bench run needs --provider (use 'mock' explicitly for the simulated provider)");
          const csv = (x) => (x ? x.split(",").map((v) => v.trim()).filter(Boolean) : undefined);
          const res = await b.runBenchmark({ provider: opt.provider, model: opt.model, modes: csv(opt.modes), scenarios: csv(opt.scenarios), trials: Number(opt.trials || opt.repeats || 1), createdBy: `local:${os.userInfo().username}`, wait: true });
          console.error(`batch ${res.batchId}: ${res.status}${res.error ? ` (${res.error})` : ""}`);
          await report(res.batchId);
          if (res.status !== "completed") process.exitCode = 1;
          return;
        }
        if (sub === "list") {
          const rows = await b.listBatches(50);
          if (opt.json) return out(rows);
          for (const r of rows) console.log(`${r.id}  ${r.createdAt.toISOString().slice(0, 19)}  ${r.status.padEnd(11)} ${r.provider}/${r.model}${r.simulated ? " (simulated)" : ""}  modes=${r.modes.join(",")} trials=${r.trials} runs=${r.totalRuns}`);
          return;
        }
        if (sub === "report") {
          if (!pos[2]) die("bench report needs a batch id (see: aegisrun bench list)");
          return report(pos[2]);
        }
        die("usage: aegisrun bench run|list|report");
        return;
      }
      default:
        die(`unknown command '${c}'\n\n${HELP}`);
    }
  } finally {
    await h.close();
  }
}

// The process exits when the command is done (a worker, or `logs --follow`, never resolve). Flush stdout first.
cmd()
  .then(() => process.stdout.write("", () => process.exit(process.exitCode ?? 0)))
  .catch((e) => die(e.message, 1));
