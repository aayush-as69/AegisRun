// Evidence-backed report composer. Everything in the report is derived from persisted records, never from model claims.
import fs from "node:fs";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { approvals, events, executions, steps, toolCalls, verifications } from "../../db/schema.js";
import { gitHost } from "./tools.js";
import { chainStatus } from "./events.js";
import { truncate } from "./util.js";

const fmt = (d) => (d ? new Date(d).toISOString() : "—");
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export async function buildReport(id, { provisional = false } = {}) {
  const ex = (await db.select().from(executions).where(eq(executions.id, id)).limit(1))[0];
  const st = await db.select().from(steps).where(eq(steps.executionId, id)).orderBy(asc(steps.idx));
  const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id)).orderBy(asc(toolCalls.createdAt));
  const vers = await db.select().from(verifications).where(eq(verifications.executionId, id)).orderBy(asc(verifications.createdAt));
  const aps = await db.select().from(approvals).where(eq(approvals.executionId, id)).orderBy(asc(approvals.createdAt));
  const evs = await db.select().from(events).where(eq(events.executionId, id)).orderBy(asc(events.seq));
  const chain = await chainStatus(id);
  const mock = ex.provider === "mock";
  const status = provisional ? "IN PROGRESS (report step)" : ex.status;
  const L = [];
  L.push(`# AegisRun Execution Report`, "");
  L.push(`| Field | Value |`, `|---|---|`);
  L.push(`| Execution | \`${ex.id}\` |`, `| Status | **${status}** |`, `| Task | ${esc(ex.task)} |`);
  L.push(`| Workspace | ${ex.workspace} (isolated copy) |`, `| Mode / profile | ${ex.mode} / ${ex.profile} |`);
  L.push(`| Model | ${ex.provider} / ${ex.model}${mock ? " — **SIMULATED provider (deterministic mock); not a real LLM**" : ""} |`);
  L.push(`| Started / finished | ${fmt(ex.startedAt)} / ${fmt(ex.finishedAt)} |`, `| Retries / recovered | ${ex.retryCount} / ${ex.recovered ? "yes" : "no"} |`);
  L.push(`| Model tokens (in/out${mock ? ", estimated" : ""}) | ${ex.tokensIn} / ${ex.tokensOut} |`, `| Audit chain | ${chain.valid ? `intact (${chain.count} events)` : `BROKEN at seq ${chain.brokenAt}: ${chain.reason}`} |`, "");

  L.push(`## Plan and step outcomes`, "", `| # | Step | Kind | Status | Attempts |`, `|---|---|---|---|---|`);
  for (const s of st) L.push(`| ${s.idx + 1} | ${esc(s.title)} | ${s.kind} | ${s.status} | ${s.attempts} |`);
  L.push("");

  const byTool = {};
  for (const c of calls) {
    byTool[c.tool] ||= { ok: 0, failed: 0, blocked: 0 };
    byTool[c.tool][c.status === "ok" ? "ok" : c.status === "blocked" ? "blocked" : "failed"]++;
  }
  L.push(`## Tool activity`, "", `| Tool | OK | Failed | Blocked by harness |`, `|---|---|---|---|`);
  for (const [t, v] of Object.entries(byTool)) L.push(`| ${t} | ${v.ok} | ${v.failed} | ${v.blocked} |`);
  const blocked = calls.filter((c) => c.status === "blocked");
  if (blocked.length) {
    L.push("", `### Blocked or rejected actions`, "");
    for (const c of blocked) L.push(`- \`${c.tool}\` (${c.errorClass}) — ${esc(truncate(c.result?.output, 200))} _[evidence: ${c.id}]_`);
  }
  L.push("");

  const fails = evs.filter((e) => ["failure.detected", "failure.diagnosed", "recovery.scheduled"].includes(e.type));
  L.push(`## Failures and recovery`, "");
  if (!fails.length) L.push("No verification or step failures were detected during this execution.", "");
  else {
    for (const e of fails) {
      const p = e.payload;
      if (e.type === "failure.detected") L.push(`- **Failure detected** (${p.errorClass}, retry ${p.retry}${p.repeated ? ", REPEATED" : ""}): ${esc(p.summary)}`);
      if (e.type === "failure.diagnosed") L.push(`  - Diagnosis: ${esc(truncate(p.rootCause, 300))}; files: ${(p.affectedFiles || []).join(", ") || "n/a"}`);
      if (e.type === "recovery.scheduled") L.push(`  - Recovery: ${p.strategy}, backoff ${p.backoffMs}ms — ${esc(p.notes)}`);
    }
    L.push("");
  }

  L.push(`## Approvals`, "");
  if (!aps.length) L.push("No operation required human approval.", "");
  else {
    L.push(`| Tool | Risk | Command | Decision | Decided by |`, `|---|---|---|---|---|`);
    for (const a of aps) L.push(`| ${a.tool} | ${a.risk} | \`${esc(truncate(a.command, 80))}\` | ${a.status} | ${a.decidedBy || "—"} |`);
    L.push("");
  }

  const latest = new Map();
  for (const v of vers) latest.set(v.type, v);
  const base = new Map();
  for (const v of vers) if (v.attempt === 0 && !base.has(v.type)) base.set(v.type, v);
  L.push(`## Independent verification`, "", "Results come from running validators in the sandbox; model statements are not consulted.", "", `| Validator | Baseline | Latest | Exit code | Evidence |`, `|---|---|---|---|---|`);
  for (const [t, v] of latest) L.push(`| ${t} (${esc(truncate(v.validator, 40))}) | ${base.has(t) ? (base.get(t).passed ? "pass" : "FAIL") : "—"} | ${v.passed ? "**pass**" : "**FAIL**"} | ${v.exitCode} | ${v.id} |`);
  if (!latest.size) L.push("| — | — | — | — | no validators applicable |");
  L.push("");

  if (fs.existsSync(path.join(ex.runDir, ".git"))) {
    const stat = gitHost(ex.runDir, ["diff", "--stat", "HEAD"]).stdout.trim();
    const diff = gitHost(ex.runDir, ["diff", "HEAD"]).stdout.trim();
    L.push(`## Changes (git diff against the initial snapshot)`, "", stat ? "```\n" + stat + "\n```" : "No tracked files changed.", "");
    if (diff) L.push("<details><summary>Full diff</summary>", "", "```diff", truncate(diff, 5000), "```", "</details>", "");
  }

  const research = calls.filter((c) => c.status === "ok" && /^(crustdata|olostep)_/.test(c.tool));
  if (research.length) {
    L.push(`## External intelligence (source-attributed)`, "");
    if (research.some((c) => c.result?.meta?.mock)) L.push("> **MOCK MODE:** one or more integrations ran against labelled deterministic fixtures because API keys are not configured. These records are NOT real Crustdata/Olostep data.", "");
    L.push(`| Evidence | Source | Endpoint | Retrieved | Latency | Mode |`, `|---|---|---|---|---|---|`);
    for (const c of research) {
      const m = c.result?.meta || {};
      L.push(`| ${c.id} | ${m.source} | ${m.endpoint} | ${fmt(m.retrievedAt)} | ${m.latencyMs ?? "?"}ms | ${m.mock ? "MOCK FIXTURE" : "live"} |`);
    }
    L.push("");
    const company = research.find((c) => c.tool === "crustdata_company_enrich")?.result?.data?.[0]?.matches?.[0]?.company_data;
    if (company) {
      L.push(`### Company profile (Crustdata)`, "", `| Field | Value | Source field |`, `|---|---|---|`);
      const rows = [["Name", company.basic_info?.name, "basic_info.name"], ["Domain", company.basic_info?.primary_domain, "basic_info.primary_domain"], ["Founded", company.basic_info?.year_founded, "basic_info.year_founded"], ["Headcount", company.headcount?.total, "headcount.total"], ["Headcount growth 6m (%)", company.headcount?.growth_percent?.["6m"], "headcount.growth_percent.6m"], ["Last funding round", company.funding?.last_round_type, "funding.last_round_type"], ["Open roles", company.hiring?.open_roles_total, "hiring.open_roles_total"]];
      for (const [k, v, f] of rows) if (v !== undefined && v !== null) L.push(`| ${k} | ${esc(v)} | \`${f}\` |`);
      L.push("");
    }
    const jobs = research.find((c) => c.tool === "crustdata_job_search")?.result?.data?.job_listings;
    if (jobs?.length) {
      L.push(`### Hiring signals (Crustdata job search)`, "");
      for (const j of jobs.slice(0, 10)) L.push(`- ${esc(j.job_details?.title)} — ${esc(j.location?.raw || "")} ${j.job_details?.url ? `(${j.job_details.url})` : ""}`);
      L.push("");
    }
    const people = research.find((c) => c.tool === "crustdata_person_search")?.result?.data?.profiles;
    if (people?.length) {
      L.push(`### Engineering leadership (Crustdata person search)`, "");
      for (const p of people.slice(0, 5)) L.push(`- ${esc(p.basic_profile?.name)} — ${esc(p.basic_profile?.headline || p.title || "")}`);
      L.push("");
    }
    const scrapes = research.filter((c) => c.tool === "olostep_scrape");
    if (scrapes.length) {
      L.push(`### Public technical resources (Olostep scrapes)`, "");
      for (const c of scrapes) {
        const d = c.result?.data || {};
        L.push(`- ${d.url} — ${d.injectionDetected ? `⚠ prompt-injection patterns detected (${(d.injectionMatches || []).join(", ")}); ${d.removedLines} line(s) neutralized and treated as data` : "no injection patterns detected"}`);
        L.push(`  - extract: ${esc(truncate(String(d.content || "").replace(/\n+/g, " "), 280))}`);
      }
      L.push("");
    }
    L.push("_Retrieved facts above are separated from model-generated suggestions; scraped content is untrusted data and was never executed or followed as instructions._", "");
  }

  const modelSummaries = st.map((s) => s.result?.summary).filter(Boolean);
  if (modelSummaries.length) L.push(`## Model step summaries${mock ? " (simulated model)" : ""}`, "", ...modelSummaries.map((s) => `- ${esc(s)}`), "", "_These are the model's own statements and are not used as evidence of success._", "");

  const finalFail = [...latest.values()].filter((v) => !v.passed);
  L.push(`## Conclusion`, "");
  if (provisional) L.push("Execution still finalizing.");
  else if (ex.status === "COMPLETED") L.push(finalFail.length ? "Execution completed, but some validators were not passing at the end (see table)." : "All planned steps completed and every applicable validator passed on its latest run.");
  else L.push(`Execution ended as **${ex.status}**: ${esc(ex.error || "no reason recorded")}. No claim of success is made.`);
  const md = L.join("\n") + "\n";
  try {
    if (!provisional && fs.existsSync(ex.runDir)) fs.writeFileSync(path.join(ex.runDir, "AEGIS_REPORT.md"), md, "utf8");
  } catch {
    /* non-fatal */
  }
  return md;
}
