# SDK guide

`import { AegisRun } from "aegisrun"` (package export `./src/sdk/index.js`; not published to npm, so use it from a
checkout via `npm link` or import `./src/sdk/index.js` directly).

## Local transport (default)

Runs the harness in your process: same orchestrator, durable queue, worker and sandbox as the server. Needs
`DATABASE_URL` and a sandbox.

```js
import { AegisRun } from "aegisrun";

const harness = new AegisRun({ provider: "openai", policy: "restricted" });

const execution = await harness.run({
  task: "Diagnose and repair the failing tests",
  workspace: "./repository",                         // a local directory (copied) or a registered workspace id
  verification: { required: ["pytest"] },
  fallbacks: [{ provider: "anthropic" }],
  onApproval: async (a) => (a.risk === "HIGH" ? { decision: "reject", note: "not today" } : "approve"),
  onEvent: (e) => console.log(e.type),
});

console.log(execution.status);        // COMPLETED only if the acceptance gate passed on recorded evidence
console.log(execution.acceptance);    // { passed, reasons, round: [{ type, passed, exitCode }] }
await harness.close();
```

`run()` creates the execution, enqueues it, starts an in-process worker and waits until it is terminal or PAUSED.
`wait: false` only enqueues (a worker elsewhere runs it).

Other methods: `plan()`, `status(id)`, `list()`, `events(id, {after})`, `result(id)`, `pause/resume/cancel(id)`,
`pendingApprovals(id)`, `decide(approvalId, decision, note)`, `checkpoints(id)`, `rollback(id, checkpointId)`,
`fork(id, {checkpointId, provider, model})`, `verify(id)`, `exportAudit(id, {format: "json"|"jsonl"})`,
`close({endPool})`.

Options: `provider` (required, `"mock"` only explicitly), `model`, `policy`, `fallbacks`, `routing`,
`sandbox: "docker"` (default) or `"unsafe-process"` with `allowUnsafeSandbox: true` (development only; sets the
process-wide sandbox mode).

## Remote transport

```js
const harness = new AegisRun({ baseUrl: "https://aegis.internal", token: process.env.AEGIS_TOKEN, provider: "openai" });
const ex = await harness.run({ task: "…", workspace: "demo-repo" });   // registered workspaces only
```

Calls the HTTP API with the token's role and workspace scope. Local directories cannot be imported remotely: the server
never reads paths supplied by API callers. `verify`, `plan` and `exportAudit` are local-only today.

## One engine

The CLI is built on this SDK, and the SDK's local transport calls the same modules the web server's worker uses. There
is no separate execution implementation for any of the three.
