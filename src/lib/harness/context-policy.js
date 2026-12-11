// Context engineering: what the model is shown for each call, and in what form.
//
// 1. Step-scoped tools. Each plan step kind is offered the tools that fit it (no web research while fixing code, no
//    edits while verifying). This narrows what the model chooses between; it is NOT a permission boundary: a call to a
//    tool outside the step's set is still validated and authorised by the normal policy, and is recorded as
//    `context.off_catalog_tool` so the effect of scoping is measurable.
// 2. Two-tier tool descriptions. Choosing a tool needs names, one-line purposes and argument signatures; filling in
//    arguments needs the full JSON Schema of the one chosen tool. selectTool gets the compact form, generateAction the
//    full schema of its tool only.
// 3. De-duplication on the wire (adapters/index.js wirePayload): the current step and this step's actions are not sent
//    twice.

// Built-in tools per step kind. Tools from plugins and enabled MCP servers are added to every step that can act on the
// workspace or research, because the operator opted in to them explicitly.
export const STEP_TOOLS = {
  inspect: ["list_dir", "read_file", "search_code", "find_symbol", "git_status", "git_diff", "shell"],
  baseline: ["run_tests", "lint", "list_dir", "read_file", "shell"],
  cleanup: ["list_dir", "read_file", "search_code", "git_status", "delete_file", "shell"],
  fix: ["read_file", "search_code", "find_symbol", "list_dir", "edit_file", "write_file", "delete_file", "format_file", "shell", "run_python", "run_tests", "lint", "git_diff"],
  verify: ["git_diff", "git_status", "run_tests", "lint", "read_file"],
  research_crustdata: ["crustdata_company_enrich", "crustdata_company_identify", "crustdata_company_search", "crustdata_person_search", "crustdata_person_enrich", "crustdata_job_search"],
  research_olostep: ["olostep_search", "olostep_scrape", "olostep_answer"],
};
const EXTRA_TOOLS_STEPS = new Set(["inspect", "fix", "custom", "research_crustdata", "research_olostep"]);

/** The subset of a catalog offered to one step. Unknown kinds (custom, report) get everything. */
export function toolsForStep(kind, catalog) {
  const allowed = STEP_TOOLS[kind];
  if (!allowed) return catalog;
  return catalog.filter((t) => allowed.includes(t.name) || ((t.source === "plugin" || t.source === "mcp") && EXTRA_TOOLS_STEPS.has(kind)));
}

/** "path, maxBytes?: integer" — the argument names, types and optionality from a JSON Schema, in one line. */
export function argSignature(schema) {
  const props = schema?.properties || {};
  const req = new Set(schema?.required || []);
  return Object.entries(props)
    .map(([k, v]) => {
      const t = v?.enum ? v.enum.map((x) => JSON.stringify(x)).join("|") : Array.isArray(v?.type) ? v.type.join("|") : v?.type || "any";
      return `${k}${req.has(k) ? "" : "?"}: ${t === "array" && v.items?.type ? `${v.items.type}[]` : t}`;
    })
    .join(", ");
}

const firstSentence = (s) => {
  const t = String(s || "").trim();
  const m = /^(.{20,160}?[.!?])(\s|$)/.exec(t);
  return (m ? m[1] : t).slice(0, 160);
};

/** Compact entry for choosing a tool. */
export const compactTool = (t) => ({ name: t.name, purpose: firstSentence(t.description), args: argSignature(t.inputSchema) });

/** Full entry for producing a tool's arguments. */
export const fullTool = (t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });
