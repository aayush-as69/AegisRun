# CLI guide

`bin/aegisrun.js` (also `npm run aegisrun -- <command>` or, after `npm link`, `aegisrun <command>`). It uses the local
SDK transport, so it drives the **same** orchestrator, queue, worker and sandbox as the web server. It needs
`DATABASE_URL` (read from `.env`) and a ready sandbox for `run`/`fork`/`verify`.

## Run a task on a local directory

```bash
aegisrun init                                   # writes aegisrun.yaml
aegisrun plan                                   # classify + plan; nothing executes
aegisrun run                                    # import, plan, execute, verify; waits for the verdict
aegisrun run --task "Fix the failing tests" --workspace ./repo --provider openai --policy restricted
```

* `--workspace` can also be `github:owner/repo[#ref]` or `https://github.com/owner/repo` (shallow clone of a public
  repository on the machine running the CLI). Such runs can export a patch and a PR body but cannot `apply`.
* The directory is **copied** into a fresh run directory; the original is never modified until you run `apply`. `.git`, `node_modules`,
  virtualenvs, caches, `.env*`, keys and symlinks are not copied.
* In a terminal, approvals are asked interactively (shows command, files, reason, effect and action hash). With `--yes`
  or without a TTY, approvals wait for `aegisrun approve <id>` from another shell, or time out and are rejected.
* Exit code: `0` only when the run ends `COMPLETED` (acceptance gate passed), `1` otherwise, `2` for usage errors.
* `--detach` only enqueues; run `aegisrun worker` (or the worker service) to execute it.
* `--json` prints machine-readable results for every command.

## Operate executions

| Command | What it does |
|---|---|
| `status [id]` | one execution, or the 20 most recent |
| `logs <id> [--follow]` | event timeline from the hash-chained log |
| `inspect <id>` | every state transition with reason and actor, acceptance verdict, latest verification round |
| `pause / resume / cancel <id>` | pause checkpoints at the next step boundary; resume continues from the checkpoint |
| `approvals [id]`, `approve <approvalId> [--reject] [--note …]` | pending approvals and decisions |
| `tools` | every tool's manifest |
| `mcp [--health]` | registered MCP servers: state, isolation, credentials passed, exposed and withheld tools |
| `checkpoints <id>` | checkpoints with their workspace snapshot ids |
| `rollback <id> [checkpointId]` | restore a PAUSED execution's workspace to a checkpoint; `resume` continues from that step |
| `fork <id> [checkpointId] [--provider p] [--wait]` | new execution continuing from a checkpoint, optionally on another provider |
| `verify <id>` | re-run verification on the workspace now against the sealed oracle (read-only check, records nothing) |
| `replay <id> [--compare id2]` | replay the **recorded** events; no model or tool is invoked. Compare state paths and verification outcomes of two runs |
| `export <id> [--format json\|jsonl] [--out f]` | audit export with integrity verdict |
| `diff <id> [--stat] [--file f]` | what the execution changed relative to the original import (harness files and caches excluded) |
| `patch <id> [--out f]` | binary-safe patch of the whole change |
| `apply <id> [--branch name\|auto] [--commit] [--message m]` | apply a **COMPLETED** execution's change to the directory it was imported from; refuses on conflicts (a touched file changed in the source since import), unverified runs, or a dirty repo when branching; `--branch auto` creates `aegisrun/<id>`; commits use your repository's own git identity; **never pushes** |
| `pr <id>` | pull-request title and body from recorded evidence (changed files, final verification round, gate verdict); open it yourself, e.g. `gh pr create --title … --body-file …` |
| `bench run --provider p [--model m] [--modes a,b] [--trials n] [--scenarios a,b] [--out f]` | run a benchmark batch, then print (or write) its Markdown report; exit 1 if the batch did not complete |
| `bench list [--json]` | recorded batches with status, modes and trials |
| `bench report <batchId> [--format md\|json] [--out f]` | reproducible report; JSON includes every raw run row |

## Administration

```bash
aegisrun migrate [--check]
aegisrun worker
aegisrun token create --name alice --role operator --workspaces demo-repo --days 90
aegisrun token list
aegisrun token revoke tok_…
```

## aegisrun.yaml

```yaml
version: 1
task: "Diagnose and repair the failing tests"
workspace: .                 # local directory (relative to this file) or a registered workspace id
provider: openai             # always explicit; "mock" is the simulated provider
model: gpt-4o-mini
fallbacks:                   # explicit only; mock is never allowed as a fallback for a real provider
  - { provider: anthropic }
routing:                     # optional per-role providers: planning, codegen, diagnosis, summarization, recovery
  planning: { provider: anthropic }
policy: approval-required    # read-only | approval-required | restricted | research | {mode, profile}
verification:
  required: [pytest]         # validators that must run and pass in the final round
  commands: []               # parsed by the sandbox command policy
budgets: { contextTokens: 6000, maxTotalTokens: 400000 }
retry: { limit: 3 }
approvals: { timeoutMinutes: 30 }
protectedPaths: [acceptance/]
mcpServers: [docs]           # MCP servers this run may use (registered by an operator in AEGIS_MCP_CONFIG)
```

Unknown keys and wrong types are errors. Policies: `read-only` = observe/strict, `approval-required` = assisted/standard,
`restricted` = autonomous/standard (HIGH/CRITICAL still need approval), `research` = autonomous/research.

Verification detects Python, Node, Go, Rust, Java and C/CMake projects (see `VERIFICATION_ENGINE.md`). Custom
`verification.commands` go through the sandbox command policy (`pytest …`, `python …`, `npm test`, `npm run x`, `node x`,
`go test|build|vet …`, `cargo test|build|check|clippy …`). Set `verification.install: true` to let the harness install
Node dependencies first.
