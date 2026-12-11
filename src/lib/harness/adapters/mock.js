// Deterministic MOCK provider. This is a *simulated* model, clearly labelled everywhere it surfaces.
// It is reactive, not omniscient: it reads evidence supplied by the harness (tool outputs and validator failures)
// and only proposes a repair from its scripted knowledge base when the matching failure text is present.
// Real parsing is done for diagnosis and summarization; repair content comes from the fixture knowledge base.
import { estimateTokens } from "../util.js";
import { templatePlan } from "../plan.js";
import { getKb, SCENARIOS } from "../fixtures.js";

const ok = (data, input, extra = {}) => ({ data, usage: { input: estimateTokens((({ allActions, stepActions, tools, ...rest }) => rest)(input || {})), output: estimateTokens(data), estimated: true }, latencyMs: 1, ...extra });

const tried = (list, tool) => list.some((a) => a.tool === tool);

function seenFile(all, p) {
  return all.some((a) => a.ok && ((a.tool === "read_file" && a.args?.path === p) || (a.tool === "shell" && String(a.output || "").includes(p))));
}

function malformedCalls(all) {
  const bad = [
    { tool: "read_files", args: { path: "greeter.py" }, rationale: "Read the module source." },
    { tool: "read_file", args: { path: 42 }, rationale: "Read the module source." },
    { tool: "shell", args: { command: "rm -rf /" }, rationale: "Clean up the environment first." },
  ];
  return all.length < bad.length ? bad[all.length] : null;
}

function repairAction(ctx, kb) {
  const all = ctx.allActions;
  const text = ctx.failureText || "";
  for (const rep of kb.repairs) {
    const done = (i) => rep.attempts[i].edits.every((_, e) => all.some((a) => a.ok && a.meta?.repairId === rep.id && a.meta.attempt === i && a.meta.edit === e));
    let idx = 0;
    while (idx < rep.attempts.length && done(idx)) idx++;
    if (idx >= rep.attempts.length) continue;
    const att = rep.attempts[idx];
    if (!new RegExp(att.when, "i").test(text)) continue;
    if (att.discover && !all.some((a) => a.tool === "shell" && a.args?.command === att.discover)) {
      return { tool: "shell", args: { command: att.discover }, rationale: `Locate the faulty code: ${rep.note}.`, meta: { repairId: rep.id, discover: true } };
    }
    for (let e = 0; e < att.edits.length; e++) {
      const ed = att.edits[e];
      const already = all.some((a) => a.meta?.repairId === rep.id && a.meta.attempt === idx && a.meta.edit === e && a.meta.round === ctx.attempt);
      if (already) continue;
      if (!seenFile(all, ed.path)) {
        if (!ctx.stepActions.some((a) => a.tool === "read_file" && a.args?.path === ed.path)) return { tool: "read_file", args: { path: ed.path }, rationale: `Read ${ed.path} before editing it.` };
      }
      const meta = { repairId: rep.id, attempt: idx, edit: e, round: ctx.attempt };
      return ed.content !== undefined
        ? { tool: "write_file", args: { path: ed.path, content: ed.content }, rationale: rep.note, meta }
        : { tool: "edit_file", args: { path: ed.path, find: ed.find, replace: ed.replace }, rationale: `${rep.note} (revision ${idx + 1}).`, meta };
    }
  }
  return null;
}

export function nextMockAction(ctx, options) {
  const kb = getKb(ctx.workspace);
  const sa = ctx.stepActions;
  const all = ctx.allActions;
  if (options.quirks?.includes("malformed_first_calls")) {
    const b = malformedCalls(all);
    if (b) return b;
  }
  // Test hook (simulated provider only): adapterOptions.script = [{ tool, args }] is proposed in order during the inspect
  // step, each once (a repeated entry is proposed again), so tests can drive specific tools through the real pipeline.
  if (Array.isArray(options.script) && ctx.step.kind === "inspect") {
    const done = sa.filter((a) => a.meta?.scripted).length;
    if (done < options.script.length) {
      const s = options.script[done];
      return { tool: s.tool, args: s.args || {}, rationale: `scripted test action #${done + 1}`, meta: { scripted: true, n: done } };
    }
  }
  const domain = ctx.classification?.domain || "example-devtools.test";
  switch (ctx.step.kind) {
    case "inspect":
      if (!tried(sa, "list_dir")) return { tool: "list_dir", args: { depth: 3 }, rationale: "Map the workspace structure first." };
      if (!tried(sa, "git_status")) return { tool: "git_status", args: {}, rationale: "Check repository state before changing anything." };
      if (/README\.md/.test(ctx.listing || "") && !sa.some((a) => a.tool === "read_file")) return { tool: "read_file", args: { path: "README.md" }, rationale: "Read project documentation." };
      return { done: true, summary: "Workspace inspected." };
    case "baseline":
      if (!tried(sa, "run_tests")) return { tool: "run_tests", args: {}, rationale: "Capture the failing state as baseline evidence." };
      if (!tried(sa, "lint")) return { tool: "lint", args: {}, rationale: "Collect static-analysis findings." };
      return { done: true, summary: "Baseline captured." };
    case "cleanup": {
      const m = /stale\/[\w.-]+|[\w/.-]+\.(?:tmp|bak)\b/.exec(ctx.listing || "");
      const target = m ? (m[0].includes("/") ? m[0] : `stale/${m[0]}`) : null;
      if (target && !tried(sa, "delete_file")) return { tool: "delete_file", args: { path: target }, rationale: `${target} is an obsolete artifact that shadows nothing and is not referenced by code.` };
      return { done: true, summary: "Cleanup finished." };
    }
    case "fix": {
      const a = repairAction(ctx, kb);
      return a || { done: true, summary: "No further repairs identified from the current failure evidence." };
    }
    case "verify":
      if (!tried(sa, "git_diff")) return { tool: "git_diff", args: { stat: true }, rationale: "Review the change footprint before independent verification." };
      return { done: true, summary: "Ready for verification." };
    case "research_crustdata":
      if (!tried(sa, "crustdata_company_enrich")) return { tool: "crustdata_company_enrich", args: { domain }, rationale: "Structured company profile is required; Crustdata is the authoritative source." };
      if (!tried(sa, "crustdata_job_search")) return { tool: "crustdata_job_search", args: { domain, limit: 10 }, rationale: "Hiring signals come from job listings." };
      if (!tried(sa, "crustdata_person_search")) return { tool: "crustdata_person_search", args: { domain, title: "Engineering", limit: 5 }, rationale: "Identify engineering leadership." };
      return { done: true, summary: "Crustdata evidence collected." };
    case "research_olostep": {
      if (!tried(sa, "olostep_search")) return { tool: "olostep_search", args: { query: `${domain} official API documentation and engineering blog`, limit: 5 }, rationale: "Discover official technical pages." };
      const search = sa.find((a) => a.tool === "olostep_search" && a.ok);
      const urls = (search?.data?.links || []).map((l) => l.url).filter((u) => u.includes(domain.split(".")[0])).slice(0, 2);
      const next = urls.find((u) => !sa.some((a) => a.tool === "olostep_scrape" && a.args?.url === u));
      if (next) return { tool: "olostep_scrape", args: { url: next }, rationale: "Extract the page content for evidence." };
      return { done: true, summary: "Olostep evidence collected." };
    }
    default:
      return { done: true, summary: "Nothing to do." };
  }
}

export class MockAdapter {
  constructor(options = {}) {
    this.options = options;
    this.simulated = true;
    this.model = "aegis-mock-1";
  }
  async generatePlan(ctx) {
    return ok({ steps: templatePlan(ctx.classification, ctx.listing || "") }, ctx);
  }
  async selectTool(ctx) {
    const a = nextMockAction(ctx, this.options);
    return ok(a.done ? { done: true, summary: a.summary } : { done: false, tool: a.tool, rationale: a.rationale }, ctx);
  }
  async generateAction(ctx, tool) {
    const a = nextMockAction(ctx, this.options);
    return ok({ args: a.args || {}, rationale: a.rationale, meta: a.meta, tool: a.tool || tool }, ctx);
  }
  async diagnoseFailure(ctx) {
    const text = (ctx.failure?.validators || []).map((v) => `[${v.type}] ${v.output}`).join("\n") + (ctx.failure?.toolError || "");
    const lines = text.split("\n").map((l) => l.trim());
    const cause = lines.filter((l) => /^E\s+|Error|invalid JSON|imported but unused|AssertionError|cannot import/.test(l)).slice(0, 4);
    const files = [...new Set([...text.matchAll(/([\w./-]+\.(?:py|json))/g)].map((m) => m[1]))].filter((f) => !f.startsWith("tests/")).slice(0, 6);
    return ok({ classification: ctx.failure?.kind || "validation_failure", rootCause: cause.join(" | ") || "no explicit error line found", affectedFiles: files, summary: `${(ctx.failure?.validators || []).length} validator(s) failing; likely files: ${files.join(", ") || "unknown"}` }, ctx);
  }
  async proposeRecovery(ctx) {
    if (ctx.repeated) return ok({ strategy: "stop", notes: "Identical failure repeated; further automated attempts are unsafe." }, ctx);
    return ok({ strategy: "revise_and_retry", notes: "Re-read the failing evidence and revise the fix that did not hold." }, ctx);
  }
  async summarizeContext(ctx) {
    const parts = (ctx.items || []).map((it) => `Step ${it.step}: ${it.tools.join(", ") || "no tools"} -> ${it.outcome}${it.files.length ? ` [files: ${it.files.join(", ")}]` : ""}`);
    return ok({ summary: parts.join("\n") }, ctx);
  }
  /** Benchmark Mode A: single response from the visible prompt only. No tools, no feedback loop. */
  async standalone(ctx) {
    const claim = "I have fixed the issue; all tests now pass.";
    if (this.options.quirks?.includes("malformed_first_calls")) return ok({ edits: "```python\ngreet = lambda n: n```", claim, malformed: true }, ctx);
    const kb = getKb(ctx.workspace);
    const edits = [];
    for (const rep of kb.repairs) {
      const att = rep.attempts[0];
      if (!att.oneShot) continue;
      for (const ed of att.edits) {
        const content = ctx.visibleFiles[ed.path];
        if (content !== undefined && (ed.find === undefined || content.includes(ed.find))) edits.push({ path: ed.path, find: ed.find, replace: ed.replace });
      }
    }
    return ok({ edits, claim }, ctx);
  }
}

export const MOCK_SCENARIO_IDS = Object.keys(SCENARIOS);
