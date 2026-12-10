// Deterministic verification engine. Results are produced by running real validators; model claims are never consulted.
import fs from "node:fs";
import path from "node:path";
import { runSandboxed, ensurePythonDeps } from "./sandbox.js";
import { assessShell, gitHost, isTestPath, validateArgs } from "./tools.js";
import { sha256, truncate } from "./util.js";
import { checkIntegrity, prepareVerificationSnapshot, removeSnapshot } from "./protected.js";
import { ECOSYSTEMS, detectEcosystems, toolchainMissing } from "./ecosystems.js";

const SYNTAX_PY = `import ast, sys, pathlib
bad = 0
for p in pathlib.Path('.').rglob('*.py'):
    if any(part.startswith('.') or part == '__pycache__' for part in p.parts):
        continue
    try:
        ast.parse(p.read_text(encoding='utf-8'), filename=str(p))
    except SyntaxError as e:
        print(f"{p}:{e.lineno}: SyntaxError: {e.msg}")
        bad = 1
sys.exit(bad)
`;

const IMPORT_PY = `import importlib, sys
bad = 0
for m in sys.argv[1:]:
    try:
        importlib.import_module(m)
    except BaseException as e:
        print(f"{m}: {type(e).__name__}: {e}")
        bad = 1
sys.exit(bad)
`;

function walk(root, dir = "", out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "__pycache__" || e.name === "node_modules") continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) walk(root, rel, out);
    else out.push(rel);
  }
  return out;
}

function importableModules(files) {
  const mods = [];
  for (const f of files.filter((x) => x.endsWith(".py"))) {
    if (isTestPath(f) || /(^|\/)(setup|conftest)\.py$/.test(f)) continue;
    const parts = f.slice(0, -3).split("/");
    if (parts[parts.length - 1] === "__init__") parts.pop();
    if (parts.length) mods.push(parts.join("."));
  }
  return [...new Set(mods)].sort();
}

const mk = (type, validator, exitCode, output, t0) => ({ type, validator, exitCode, passed: exitCode === 0, output: truncate(output.trim(), 6000), durationMs: Date.now() - t0, executedAt: new Date(t0).toISOString() });

async function sandboxed(type, validator, argv, root, timeoutMs = 60000) {
  const t0 = Date.now();
  const r = await runSandboxed({ argv, cwd: root, timeoutMs, maxOutput: 256 * 1024 });
  let out = `${r.stdout}${r.stderr ? "\n" + r.stderr : ""}`;
  let code = r.exitCode;
  if (r.timedOut) out += "\n[timed out]";
  if (r.spawnError) out += `\n[infrastructure] ${r.spawnError}`;
  const missing = !r.spawnError && toolchainMissing(r);
  if (missing) out += `\n[infrastructure] '${argv[0]}' is not available in the sandbox image; this check could not run`;
  if (code === null || code === undefined) code = 1;
  const res = mk(type, validator, code, out, t0);
  if (r.spawnError || missing) res.infrastructure = true;
  return res;
}

const NODE_SYNTAX = `const fs=require("fs"),p=require("path"),{execFileSync}=require("child_process");let bad=0;
const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){if(e.name.startsWith(".")||e.name==="node_modules")continue;const f=p.join(d,e.name);
if(e.isDirectory())walk(f);else if(/\\.(c|m)?js$/.test(e.name)){try{execFileSync(process.execPath,["--check",f],{stdio:"pipe"})}catch(x){bad=1;process.stdout.write(String(x.stderr))}}}};
walk(".");process.exit(bad);`;

/**
 * Run the applicable validators for a workspace.
 * With `vault` ({ dir, label }) the protected acceptance files are checked against their out-of-workspace copies and
 * every code-executing validator runs in a fresh snapshot where those files are restored from the vault.
 */
export async function runVerification({ root, config = {}, only, vault = null }) {
  await ensurePythonDeps();
  const results = [];
  const want = (t) => !only || only.includes(t);
  let execRoot = root;
  let snapshot = null;
  if (vault?.dir) {
    if (want("protected_integrity")) {
      const t0 = Date.now();
      let r;
      try {
        r = checkIntegrity(root, vault.dir);
      } catch (e) {
        r = { ok: false, error: e.message, modified: [], deleted: [], added: [] };
      }
      const lines = r.error
        ? [`vault error: ${r.error}`]
        : [...r.modified.map((f) => `modified: ${f}`), ...r.deleted.map((f) => `deleted: ${f}`), ...r.added.map((f) => `added: ${f}`)];
      results.push(mk("protected_integrity", "sha256(workspace protected files) == sha256(vault copy)", r.ok ? 0 : 1, r.ok ? `${r.protectedCount} protected file(s) unchanged` : `protected acceptance files were tampered with:\n${lines.join("\n")}`, t0));
    }
    try {
      snapshot = prepareVerificationSnapshot(root, vault.dir, vault.label);
      execRoot = snapshot;
    } catch (e) {
      results.push(Object.assign(mk("acceptance_snapshot", "restore protected files from vault", 1, `could not build verification snapshot: ${e.message}`, Date.now()), { infrastructure: true }));
      return results;
    }
  }
  try {
    await runValidators({ root, execRoot, config, want, results });
  } finally {
    removeSnapshot(snapshot);
  }
  return results;
}

async function runValidators({ root, execRoot, config, want, results }) {
  const files = walk(execRoot);
  const hasPy = files.some((f) => f.endsWith(".py"));
  const hasTests = files.some((f) => f.endsWith(".py") && isTestPath(f));

  if (want("pytest") && hasTests) results.push(await sandboxed("pytest", "python -m pytest -q --tb=short", ["python", "-m", "pytest", "-q", "--tb=short", "--no-header"], execRoot));
  if (want("syntax") && hasPy) results.push(await sandboxed("syntax", "ast.parse over all .py files", ["python", "-c", SYNTAX_PY], execRoot));
  if (want("imports") && hasPy) {
    const mods = importableModules(files);
    if (mods.length) results.push(await sandboxed("imports", `importlib.import_module x${mods.length}`, ["python", "-c", IMPORT_PY, ...mods], execRoot));
  }
  if (want("lint") && hasPy) results.push(await sandboxed("lint", "python -m pyflakes .", ["python", "-m", "pyflakes", "."], execRoot));

  // Other ecosystems (Node, Go, Rust, Java, C/CMake). Compiled ecosystems get a longer timeout.
  const ecoTimeout = Math.min(Math.max(Number(config.verifyTimeoutMs) || 300_000, 10_000), 1_800_000);
  for (const id of detectEcosystems(files)) {
    if (id === "python") continue;
    const eco = ECOSYSTEMS.find((e) => e.id === id);
    for (const v of eco.validators(execRoot)) {
      if (!want(v.type) && !want(id)) continue;
      if (v.precheckFailure) {
        results.push(Object.assign(mk(v.type, v.validator, 1, v.precheckFailure, Date.now()), { infrastructure: true }));
        continue;
      }
      const r = v.nodeSyntax ? await sandboxed(v.type, v.validator, ["node", "-e", NODE_SYNTAX], execRoot, ecoTimeout) : await sandboxed(v.type, v.validator, v.argv, execRoot, ecoTimeout);
      if (v.optional && r.infrastructure) continue; // e.g. clippy not installed: skip, do not count as a pass
      results.push(r);
    }
  }

  if (want("config")) {
    const jsons = files.filter((f) => f.endsWith(".json"));
    if (jsons.length) {
      const t0 = Date.now();
      const errs = [];
      let verifyCfg = {};
      for (const f of jsons) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(execRoot, f), "utf8"));
          if (f === "aegis.verify.json") verifyCfg = parsed;
        } catch (e) {
          errs.push(`${f}: invalid JSON (${e.message})`);
        }
      }
      for (const [f, schema] of Object.entries(verifyCfg.jsonSchemas || {})) {
        try {
          const errors = validateArgs(schema, JSON.parse(fs.readFileSync(path.join(execRoot, f), "utf8")), f);
          errs.push(...errors.map((e) => `${f}: schema violation: ${e}`));
        } catch {
          /* already reported as invalid JSON */
        }
      }
      results.push(mk("config", `JSON parse + schema over ${jsons.length} file(s)`, errs.length ? 1 : 0, errs.join("\n") || `${jsons.length} JSON file(s) valid`, t0));
    }
  }

  if (want("git_diff")) {
    const t0 = Date.now();
    const changed = gitHost(root, ["diff", "--name-only", "HEAD"]);
    const untracked = gitHost(root, ["ls-files", "--others", "--exclude-standard"]);
    if (changed.exitCode !== 0) results.push(Object.assign(mk("git_diff", "git diff --name-only HEAD", 1, `git unavailable: ${changed.stderr || changed.error?.message}`, t0), { infrastructure: true }));
    else {
      const list = [...changed.stdout.split("\n"), ...untracked.stdout.split("\n")].map((s) => s.trim()).filter((f) => f && !/__pycache__|\.pytest_cache/.test(f));
      const violations = list.filter((f) => isTestPath(f) || f === "aegis.verify.json");
      const stat = gitHost(root, ["diff", "--stat", "HEAD"]).stdout;
      results.push(mk("git_diff", "git diff --name-only HEAD (protected-file check)", violations.length ? 1 : 0, violations.length ? `protected files modified: ${violations.join(", ")}` : `${list.length} changed file(s); no protected files touched\n${stat}`, t0));
    }
  }

  if (want("custom")) {
    for (const cmd of config.verifyCommands || []) {
      const t0 = Date.now();
      const a = assessShell(cmd);
      if (a.denied) results.push(mk("custom", cmd, 126, `custom verification command rejected by sandbox policy: ${a.denied}`, t0));
      else results.push(await sandboxed("custom", cmd, a.argv, execRoot));
    }
  }
}

/** Evidence validator for research workflows (Crustdata / Olostep). Pure function over recorded tool calls. */
export function verifyEvidence(calls, classification) {
  const t0 = Date.now();
  const problems = [];
  const okCalls = calls.filter((c) => c.status === "ok" && /^(crustdata|olostep)_/.test(c.tool));
  for (const c of okCalls) {
    const m = c.result?.meta;
    if (!m || !m.source || !m.retrievedAt || !m.endpoint) problems.push(`${c.tool} (${c.id}): missing source/retrieval metadata`);
  }
  if (classification?.needsCrustdata && !okCalls.some((c) => c.tool.startsWith("crustdata_"))) problems.push("no successful Crustdata call recorded");
  if (classification?.needsOlostep) {
    if (!okCalls.some((c) => c.tool === "olostep_search")) problems.push("no successful Olostep search recorded");
    if (!okCalls.some((c) => c.tool === "olostep_scrape" && c.args?.url)) problems.push("no successful Olostep scrape with a source URL recorded");
  }
  const flagged = okCalls.filter((c) => c.result?.data?.injectionDetected).length;
  const note = `${okCalls.length} evidence record(s); ${flagged} contained prompt-injection patterns (neutralized, treated as data)`;
  return mk("evidence", "source/retrieval-metadata check", problems.length ? 1 : 0, problems.length ? problems.join("\n") : note, t0);
}

/** Stable signature of a failing verification round, used to detect repeated identical failures. */
export function failureSignature(results) {
  const failing = results.filter((r) => !r.passed);
  const lines = failing.map((r) => `${r.type}:` + r.output.split("\n").filter((l) => /^E\s|Error|invalid JSON|unused|violation|protected|FAILED|ERROR/.test(l)).slice(0, 6).map((l) => l.replace(/0x[0-9a-f]+|\d+(\.\d+)?s\b/g, "#")).join("|"));
  return sha256(lines.sort().join("\n"));
}
