// Final acceptance gate. Pure function over recorded evidence: the model's claims are never an input.
//
// An execution may reach COMPLETED only if:
//   1. at least one non-baseline verification round was actually executed (records exist, with exit codes);
//   2. every validator in the LATEST round passed;
//   3. when a protected-file vault exists, that round includes a passing protected_integrity check;
//   4. no state-changing tool call succeeded after that round started (so the verified workspace is the final one);
//   5. no validator in that round was an infrastructure failure (a validator that could not run is not a pass);
//   6. at least one functional check (tests, build, lint, syntax/imports, evidence) ran: structural checks alone
//      (integrity, git diff, JSON config) cannot complete an execution.

const STRUCTURAL = new Set(["protected_integrity", "git_diff", "config", "acceptance_snapshot"]);
const MUTATING_TOOLS = new Set(["write_file", "edit_file", "delete_file", "format_file", "shell", "run_python"]);

const ts = (x) => new Date(x?.createdAt ?? x?.created_at ?? 0).getTime();

export function latestRound(verifications) {
  const rounds = verifications.filter((v) => (v.attempt ?? 0) > 0);
  if (!rounds.length) return [];
  const last = rounds.reduce((a, b) => (ts(b) >= ts(a) ? b : a));
  return rounds.filter((v) => v.attempt === last.attempt && v.stepId === last.stepId);
}

/**
 * @param {object} p
 * @param {Array} p.verifications  rows: { type, passed, exitCode, attempt, stepId, createdAt, infrastructure? }
 * @param {Array} p.toolCalls      rows: { tool, status, createdAt, args }
 * @param {boolean} p.requireIntegrity  true when the execution has a protected-file vault
 * @param {string[]} [p.requiredTypes]  validator types the verification contract requires (e.g. ["pytest"])
 */
export function acceptanceGate({ verifications = [], toolCalls = [], requireIntegrity = false, requiredTypes = [] }) {
  const reasons = [];
  const round = latestRound(verifications);
  if (!round.length) {
    return { ok: false, reasons: ["no verification was executed; an execution cannot complete on unverified claims"], round: [] };
  }
  const failing = round.filter((v) => !v.passed);
  if (failing.length) reasons.push(`latest verification round has failures: ${failing.map((v) => v.type).join(", ")}`);
  const infra = round.filter((v) => v.infrastructure);
  if (infra.length) reasons.push(`validators could not run: ${infra.map((v) => v.type).join(", ")}`);
  const missingExit = round.filter((v) => v.exitCode === null || v.exitCode === undefined);
  if (missingExit.length) reasons.push(`validators without a recorded exit code: ${missingExit.map((v) => v.type).join(", ")}`);
  if (requireIntegrity && !round.some((v) => v.type === "protected_integrity" && v.passed)) reasons.push("protected acceptance files were not verified intact");
  for (const t of requiredTypes) if (!round.some((v) => v.type === t)) reasons.push(`verification contract requires '${t}' but it did not run`);
  // Structural checks alone prove nothing about behaviour: a repository with no tests, build or lint cannot "pass".
  if (!round.some((v) => !STRUCTURAL.has(v.type))) reasons.push("no functional check ran (no tests, build, lint or evidence validator was detected); add verification.commands or required validators");
  const start = Math.min(...round.map(ts));
  const after = toolCalls.filter((c) => c.status === "ok" && MUTATING_TOOLS.has(c.tool) && !(c.meta?.observation) && ts(c) > start);
  if (after.length) reasons.push(`workspace changed after verification (${after.map((c) => c.tool).join(", ")}); the final state was never verified`);
  return { ok: reasons.length === 0, reasons, round: round.map((v) => ({ type: v.type, passed: v.passed, exitCode: v.exitCode })) };
}
